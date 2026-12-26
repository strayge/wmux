/** Persistent provider inventory. Reads never install, migrate, repair or remove integrations. */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createHash } from 'crypto';
import type { IntegrationEntry, IntegrationFeature, IntegrationTarget } from '../shared/agent-integrations';
import { readRenderedInstructions } from './agent-instructions';
import { getCliBinPath } from './cli-paths';
import { ensureClaudeContext, ensureClaudeHooks, getClaudeMdPath, getClaudeSkillPath, getHookScriptPath, applyWmuxHooks, claudePluginIssue } from './claude-context';
import { ensureOpencodeContext, ensureOpencodePlugin } from './opencode-context';
import { ensureKiroContext, getKiroSteeringPath } from './kiro-context';
import { ensureOmpContext, ensureOmpExtension, getOmpAgentDir, getOmpAgentsMdPath } from './omp-context';
import { ensurePiExtension, getPiAgentDir, getPiExtensionPath, piInstructions, piInstructionsForReference, PI_CONTEXT_FILE_NAMES } from './pi-context';
import { ensureGrokHooks, getGrokHome, getGrokRulesPath, getGrokHooksPath, buildGrokHooks } from './grok-context';
import { ensureQwenContext, ensureQwenHooks, getQwenHome, getQwenContextPath, getQwenSettingsPath, applyQwenHooks, qwenHookStubSource, QWEN_HOOK_STUB } from './qwen-context';
import { ensureAgyPlugin, getAgyPluginDir, buildAgyHooks, buildAgyPluginManifest } from './agy-context';
import { ensureHermesPlugin, removeHermesPlugin, getHermesHome, getHermesPluginDir, hermesProfiles, findHermesExecutable, hermesConfigEnablesWmux, hermesConfigRoutesPanes } from './hermes-context';
import { listWslIntegrations, changeWslIntegration } from './wsl-claude-hooks';
import { artifactPayload, inspectArtifacts, rememberArtifacts, removeArtifacts, verifyArtifactsInstalled, type IntegrationArtifact } from './integration-ownership';
import { readIntegrationFile } from './integration-file';
import { integrationT } from './agent-integration-i18n';

interface Provider {
  id: string;
  name: string;
  home: string;
  instructions?: IntegrationArtifact[];
  status?: IntegrationArtifact[];
  installInstructions?: () => void;
  installStatus?: () => void | Promise<void>;
}
function directory(file: string): boolean { try { return fs.statSync(file).isDirectory(); } catch { return false; } }
function resource(folder: string, file: string): string | undefined {
  let root = path.join(__dirname, '../../resources');
  try { if ((require('electron') as typeof import('electron')).app.isPackaged) root = process.resourcesPath; } catch { /* Node tests. */ }
  try { return fs.readFileSync(path.join(root, folder, file), 'utf8'); } catch { return undefined; }
}
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

// Pre-receipt Windows packages can contain CRLF. Normalize only for matching
// known releases, never for saved receipts or the revision a user confirmed.
function legacyGuide(payload: string, ...hashes: string[]): boolean {
  const original = payload.replaceAll('\r\n', '\n').replaceAll(getCliBinPath(), '{{WMUX_CLI_BIN}}');
  return hashes.includes(sha256(original));
}
const legacyInstructions = (payload: string) => payload.endsWith('\n')
  ? legacyGuide(payload, '2b3a8fb442d2150206752c18468e27ae6ec712925eea3dc44e7537498bfe34d1', 'c223c924811f813eaca52cce62412fdb2e0bcff6aa20d81bce4fa2446afb7c4c',
    'f98fedf1da6c3a9cb558a9a38a392b57d4ce1a4c968626195ad41c299355215a', 'dd5f3c39e01a297cfa3f61c2cfb7bd2bfdd8641dd16671a31dcea16ebbdeec3a', 'cd74d7fa1683215444510e8dafdf745ec91c057b2d0a7d36c7266024d119c254')
  : legacyGuide(payload, '9e7f9b93798853ed935f5ec7ba80b32bc7f3ec2737ca6c30867b9e4bb7edc857', '13f9ef94d15160274ab0c5e3c7a4a0b8c53e3250cfc0171c0821622c5e2d5a25',
    '958c6e87b0dfc5b5dec28486b353c90bbd4efd80d368cf328cbfd633cdd82116', '4ece4f1ae040bb280d470c785ed6a780d1d90df66e7b8f509b82dcdfc3b86b81', 'fc9ccf3fe69815707621f10f301e484b1e3dd7a82b56dea3037952538c38781d');

/** Pin only Pi's discovery directory. Invalid links stay on the normal refusal path. */
function linkedPiExtensions(home: string): string | undefined {
  const extensions = path.join(home, 'extensions');
  try {
    if (!fs.lstatSync(home).isDirectory() || !fs.lstatSync(extensions).isSymbolicLink()) return;
    const target = fs.realpathSync(extensions);
    if (directory(target)) return target;
  } catch { /* Missing, broken or inaccessible; let artifact inspection report it. */ }
}

function providers(selected?: string): Provider[] {
  const home = os.homedir();
  const claudeHome = path.dirname(getClaudeMdPath());
  const block = readRenderedInstructions() ?? undefined;
  const full = (file: string, expected?: string, previousHash?: string): IntegrationArtifact => ({
    path: file, expected,
    legacy: previousHash ? text => sha256(text.replaceAll('\r\n', '\n')) === previousHash : undefined,
  });
  const context = (file: string): IntegrationArtifact => ({ path: file, kind: 'block', expected: block?.trim(), legacy: legacyInstructions });
  const rules = (file: string): IntegrationArtifact => ({ path: file, expected: block ? block.trimEnd() + '\n' : undefined, legacy: legacyInstructions });
  const hooks = (file: string, expected: unknown): IntegrationArtifact => ({ path: file, kind: 'hooks', expected: JSON.stringify(expected) });
  const pi = getPiAgentDir();
  const linked = !selected || selected === 'pi' ? linkedPiExtensions(pi) : undefined;
  const extensions = path.join(pi, 'extensions');
  const piFile = (file: string): IntegrationArtifact => linked
    ? { path: path.join(linked, path.relative(extensions, file)), root: linked, logicalPath: file }
    : { path: file };
  const piEntry = piFile(getPiExtensionPath());
  const piReference = piFile(path.join(path.dirname(getPiExtensionPath()), 'reference.md'));
  const piSource = resource('pi-extension', 'wmux.js')?.replaceAll('\r\n', '\n').trimEnd();
  const piLegacy = (payload: string): boolean => {
    const match = /^([\s\S]*)\n\nwmuxExtension\.config = (\{[^\n]*\});\n?$/.exec(payload.replaceAll('\r\n', '\n'));
    if (!match) return false;
    const hash = sha256(match[1]);
    const knownSource = hash === '30753b8f633edcb4f9333fb7709cfcf1b58cad9e802567aa5529b2048e6fb8dc'
      || hash === 'e4cfb87cda4cc4179ee6369109804b0021343a824e1caecf5b38e2c9739d4126'
      || hash === '27ac9026ea03654b5a90dd9545ff3c7bf32586c68b5f04012ceb9eec4478372d'
      || hash === '95df022b932a41f77b924fdf3fa011ceac7578b1da9f2e72a6ad9aab26a5a5e5';
    try {
      const config = JSON.parse(match[2]);
      const version = knownSource ? 'legacy' : hash === '7826af95470657657c88e2c2b5950807bc8be44d78f98836d1045174f587dc02'
        ? 'v10' : hash === '2d79d0e352130810e5bce13cdd55d254149a1e47676e9160f0074f1174c8dd2c'
          ? 'v11' : match[1] === piSource ? 'current' : undefined;
      if (!version || typeof config.hooks !== 'boolean') return false;
      const instructions = config.instructions === '' ? '' : version === 'current'
        ? block?.trim() : piInstructionsForReference(piReference.path, config.hooks, version);
      if (instructions === undefined) return false;
      return match[2] === JSON.stringify({ instructions, hooks: config.hooks });
    } catch { return false; }
  };
  piEntry.legacy = piLegacy;
  const piOldEntry: IntegrationArtifact = { ...piFile(path.join(extensions, 'wmux.js')), legacy: piLegacy, legacyOnly: true };
  const reference: IntegrationArtifact = {
    ...piReference, legacyOnly: true,
    legacy: text => legacyGuide(text, 'b162e9bbae150b09c4c11045df43a936c8da63c9a017d684282f356766f3e050', '7f4d14f34fd9dc4c7e9efbc966b2d4aff775aa2025c90d162a206665eb58957f',
      'f39f09352eb9e8ccc34927d5de2fe41c7aadf3a9fdf5db343c3f79178babe951', '67cf310d9171cfa0542c6f42f37d1fe7190b65f76d7f787859f151a7ce6d0820', '5426dde5c36cc84e893dec773781292d6cb1682ac75636450e4b04bb9b6c47ee'),
  };
  const agy = getAgyPluginDir();
  const qwenStub = path.join(getQwenHome(), QWEN_HOOK_STUB);
  const result: Provider[] = [
    {
      id: 'claude', name: 'Claude Code', home: claudeHome,
      instructions: [
        { ...context(getClaudeMdPath()),
          legacy: text => legacyInstructions(text) || legacyGuide(text.replace(getClaudeSkillPath(), '{{WMUX_SKILL}}'),
            '4e09fe9add280f513acae19b013f4cfc65d218b99590a22a9464e67106e4b643', '9c1b29b2417bae5c974553d796cdcebd05bbf360848f30d9ce94b63990ed65fd') },
        { path: getClaudeSkillPath(), legacyOnly: true,
          legacy: text => legacyGuide(text, '153671ce9ca5fe769b06991fef34ac6b7846e3d89b2d41b567f70ec42e17701a', '5d092ba715dc5521cee5bb7b568567bcaaeeb92af662d87431654a5146ed96e7',
            '3517a71ed7c78fcc68e65489742da053da560eb803c49862af2532ba9e52e1e3', '82800cd5988b9545bc41f71869187c660a3e6031084901364e71ed6189546bda', 'e07d9b2189c9150af6b148fe529a94e7927ae7c90fb583e20a0889ae4e2ae55f') },
      ],
      status: [hooks(path.join(claudeHome, 'settings.json'), applyWmuxHooks({}, getHookScriptPath()))],
      installInstructions: ensureClaudeContext, installStatus: ensureClaudeHooks,
    },
    {
      id: 'pi', name: 'Pi', home: pi,
      instructions: [piEntry, piOldEntry, reference, ...PI_CONTEXT_FILE_NAMES.map(name => ({ ...context(path.join(pi, name)), legacyOnly: true }))],
      status: [piEntry, piOldEntry],
    },
    {
      id: 'omp', name: 'Oh My Pi', home: getOmpAgentDir(),
      instructions: [context(getOmpAgentsMdPath())],
      status: [full(path.join(getOmpAgentDir(), 'extensions/wmux.js'), resource('omp-extension', 'wmux.js'))],
      installInstructions: ensureOmpContext,
      installStatus: ensureOmpExtension,
    },
    {
      id: 'opencode', name: 'OpenCode', home: path.join(home, '.config/opencode'),
      instructions: [context(path.join(home, '.config/opencode/AGENTS.md'))],
      status: [full(path.join(home, '.config/opencode/plugin/wmux.js'), resource('opencode-plugin', 'wmux.js'),
        '5de2ef42772131d8587e8bb5b494f4643cf95f0c3e8a0382bf89759536ec9e4d')],
      installInstructions: ensureOpencodeContext,
      installStatus: ensureOpencodePlugin,
    },
    {
      id: 'kiro', name: 'Kiro', home: path.join(home, '.kiro'),
      instructions: [rules(getKiroSteeringPath())],
      installInstructions: ensureKiroContext,
    },
    {
      id: 'qwen', name: 'Qwen Code', home: getQwenHome(),
      instructions: [context(getQwenContextPath())],
      status: [
        hooks(getQwenSettingsPath(), applyQwenHooks({}, qwenStub.split(path.sep).join('/'))),
        full(qwenStub, qwenHookStubSource(getHookScriptPath())),
      ],
      installInstructions: ensureQwenContext,
      installStatus: ensureQwenHooks,
    },
    {
      id: 'grok', name: 'Grok', home: getGrokHome(),
      instructions: [rules(getGrokRulesPath())],
      status: [full(getGrokHooksPath(), JSON.stringify(buildGrokHooks(getHookScriptPath()), null, 2) + '\n')],
      installInstructions: () => {
        if (!block) throw new Error('Instruction resource is unavailable');
        fs.mkdirSync(path.dirname(getGrokRulesPath()), { recursive: true });
        fs.writeFileSync(getGrokRulesPath(), block.trimEnd() + '\n');
      },
      installStatus: ensureGrokHooks,
    },
    {
      id: 'agy', name: 'Antigravity', home: path.join(home, '.gemini/antigravity-cli'),
      status: [
        full(path.join(agy, 'plugin.json'), buildAgyPluginManifest()),
        full(path.join(agy, 'hooks.json'), buildAgyHooks()),
        full(path.join(agy, 'wmux-agy-hook.cjs'), resource('agy-plugin', 'wmux-agy-hook.cjs'),
          'c9f1937305c58ae5b67462bd74d4feae7b92533d683fb6b52c2dcfd37332090b'),
      ],
      installStatus: ensureAgyPlugin,
    },
  ];
  const profiles = !selected || selected.startsWith('hermes:') ? hermesProfiles(getHermesHome()) : [];
  for (const profile of profiles) {
    const dir = getHermesPluginDir(profile.dir);
    result.push({ id: `hermes:${profile.name}`, name: `Hermes (${profile.name})`, home: profile.dir,
      status: [
        full(path.join(dir, 'plugin.yaml'), resource('hermes-plugin', 'plugin.yaml')),
        full(path.join(dir, '__init__.py'), resource('hermes-plugin', '__init__.py'),
          '47e3195ae62083f6d8ca4606888be1ee3ad6e292bc16cb2752ffe81f51ad3f96'),
      ],
      installStatus: () => ensureHermesPlugin({ profile: profile.name }) });
  }
  for (const provider of result) {
    for (const artifact of [...provider.instructions ?? [], ...provider.status ?? []]) {
      artifact.root ??= provider.id === 'agy' ? path.join(home, '.gemini') : provider.home;
      artifact.owner = provider.id;
    }
  }
  return result;
}

/** Only inspect the config suffix after the extension itself passed ownership checks. */
function piFeatures([entry, legacy]: IntegrationArtifact[]): { instructions: string; hooks: boolean } {
  const raw = artifactPayload(entry) ?? artifactPayload(legacy);
  const match = raw && /\nwmuxExtension\.config = (\{[^\n]*\});\r?\n?$/.exec(raw);
  if (!match) return { instructions: '', hooks: false };
  return JSON.parse(match[1]);
}

function inspect(provider: Provider, feature: IntegrationFeature): IntegrationEntry | undefined {
  const artifacts = provider[feature];
  if (!artifacts) return undefined;
  const entry = inspectArtifacts(artifacts);
  if (entry.state === 'conflict') return entry;
  if (artifacts[0].logicalPath) entry.detail = `${path.join(provider.home, 'extensions')} → ${artifacts[0].root}`;
  if (entry.state === 'installed' || entry.state === 'legacy') {
    if (provider.id === 'pi') {
      const { instructions, hooks } = piFeatures(artifacts);
      const stale = instructions && instructions !== piInstructions();
      if (feature === 'status') {
        if (!hooks) entry.state = 'absent';
        if (stale) entry.detail = [entry.detail, integrationT()('settings.agents.detail.piRefresh')].filter(Boolean).join('\n');
      } else if (artifacts.slice(2).some(a => artifactPayload(a) !== null) || stale) {
        entry.updateAvailable = true;
      } else if (!instructions) entry.state = 'absent';
    } else if (feature === 'instructions' && artifacts.some(a => a.legacyOnly
      ? artifactPayload(a) !== null : artifactPayload(a) !== a.expected)) {
      entry.updateAvailable = true;
    }
  }
  if (provider.id.startsWith('hermes:')) {
    const configPath = path.join(provider.home, 'config.yaml');
    entry.paths.push(configPath);
    try {
      const config = readIntegrationFile(configPath) ?? '';
      entry.revision = sha256(`${entry.revision}:${config}`);
      const t = integrationT();
      if (entry.state === 'absent') {
        entry.detail = t('settings.agents.detail.hermesInstall');
      } else {
        entry.detail = t('settings.agents.detail.hermesRemove');
        if (entry.state === 'installed' && (!hermesConfigEnablesWmux(config) || !hermesConfigRoutesPanes(config))) {
          entry.state = 'pending';
          entry.detail += ` ${t('settings.agents.detail.hermesPending')}`;
        }
      }
    } catch (error) {
      entry.state = 'conflict';
      entry.detail = (error as Error).message;
    }
  }
  return entry;
}

function inspectProvider(provider: Provider): IntegrationTarget {
  return {
    id: provider.id,
    name: provider.name,
    localIssue: provider.id === 'claude' ? claudePluginIssue() : undefined,
    available: directory(provider.home) && (!provider.id.startsWith('hermes:') || !!findHermesExecutable(getHermesHome())),
    status: inspect(provider, 'status'),
    instructions: inspect(provider, 'instructions'),
  };
}
export function inspectLocalIntegration(id: string): IntegrationTarget | undefined {
  const provider = providers(id).find(candidate => candidate.id === id);
  return provider ? inspectProvider(provider) : undefined;
}
export async function listIntegrations(): Promise<IntegrationTarget[]> {
  return [...providers().map(inspectProvider), ...await listWslIntegrations()];
}
export async function changeIntegration(id: string, feature: IntegrationFeature, install: boolean, expected?: IntegrationEntry): Promise<void> {
  if (feature !== 'status' && feature !== 'instructions') throw new Error(`Unknown integration feature: ${feature}`);
  if (id.startsWith('wsl:')) return changeWslIntegration(id.slice(4), feature, install, expected);
  const provider = providers(id).find(candidate => candidate.id === id);
  if (!provider) throw new Error(`Unknown integration target: ${id}`);
  const artifacts = provider[feature];
  const before = inspect(provider, feature);
  if (!artifacts || !before) throw new Error(`${provider.name} does not support ${feature}`);
  if (expected && JSON.stringify(before) !== JSON.stringify(expected)) {
    throw new Error(`${provider.name} integration changed since confirmation; review its paths again`);
  }
  if (before.state === 'conflict') throw new Error(before.detail);
  if (install && !directory(provider.home)) throw new Error(`${provider.name} home does not exist: ${provider.home}`);
  if (install !== (before.state === 'absent')) throw new Error('Review the existing integration before changing it.');

  if (id === 'pi') {
    const current = piFeatures(artifacts);
    const hooks = feature === 'status' ? install : current.hooks;
    const instructions = feature === 'instructions' ? install : !!current.instructions;
    if (instructions || hooks) {
      ensurePiExtension({ instructions, hooks }, artifacts[0].path);
      const written = piFeatures(artifacts);
      if (written.hooks !== hooks || written.instructions !== (instructions ? piInstructions() : '')) {
        throw new Error('Could not verify the Pi extension');
      }
      // Commit the shared entry first: failed legacy cleanup must remain retryable.
      rememberArtifacts(artifacts.slice(0, 2));
      if (feature === 'instructions' && !install) removeArtifacts(artifacts.slice(2));
    } else removeArtifacts(artifacts);
  } else if (install) {
    if (id.startsWith('hermes:') && !findHermesExecutable(getHermesHome())) {
      throw new Error('Hermes executable is unavailable; no profile was changed');
    }
    await (feature === 'status' ? provider.installStatus?.() : provider.installInstructions?.());
    const installed = artifacts.filter(a => !a.legacyOnly);
    verifyArtifactsInstalled(installed);
    rememberArtifacts(installed);
  } else {
    if (id.startsWith('hermes:')) await removeHermesPlugin({ profile: id.slice(7) });
    removeArtifacts(artifacts);
  }
  const after = inspect(provider, feature)!;
  if (after.state !== (install ? 'installed' : 'absent')) {
    throw new Error(`${provider.name} ${feature} ${install ? 'installation' : 'removal'} could not be verified: ${after.detail ?? after.state}`);
  }
}
