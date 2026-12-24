"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.instanceSuffix = instanceSuffix;
exports.getAppDataDir = getAppDataDir;
exports.getPipeSocketDir = getPipeSocketDir;
exports.getPipePath = getPipePath;
exports.cliPipePath = cliPipePath;
exports.checkLocalEndpoint = checkLocalEndpoint;
/** Main, CLI and hooks need the same defaults. Standalone CLI resources can import only siblings. */
const crypto_1 = __importDefault(require("crypto"));
const fs_1 = __importDefault(require("fs"));
const os_1 = __importDefault(require("os"));
const path_1 = __importDefault(require("path"));
function instanceSuffix(env, platform) {
    const name = env.WMUX_INSTANCE?.trim();
    if (!name)
        return '';
    // Mac socket names must fit sockaddr_un even with a long or path-like instance name.
    return '-' + (platform === 'darwin' ? crypto_1.default.createHash('sha256').update(name).digest('hex').slice(0, 16) : name);
}
function getAppDataDir(env = process.env, platform = process.platform, homeDir = os_1.default.homedir()) {
    const suffix = instanceSuffix(env, platform);
    if (platform === 'darwin')
        return path_1.default.posix.join(homeDir, 'Library', 'Application Support', `wmux-macos${suffix}`);
    return path_1.default.join(env.APPDATA || path_1.default.join(homeDir, 'AppData', 'Roaming'), `wmux${suffix}`);
}
function getPipeSocketDir(uid = process.getuid?.()) {
    if (uid === undefined)
        throw new Error('Unix socket requires a user ID');
    return `/tmp/wmux-macos-${uid}`;
}
/** A server must not bind to a client override inherited from a parent pane. */
function getPipePath(env = process.env, platform = process.platform, uid = process.getuid?.()) {
    const suffix = instanceSuffix(env, platform);
    if (platform !== 'darwin')
        return `\\\\.\\pipe\\wmux${suffix}`;
    return `${getPipeSocketDir(uid)}/wmux${suffix}.sock`;
}
function cliPipePath(env, platform = process.platform, uid = process.getuid?.()) {
    return env.WMUX_PIPE?.trim() || getPipePath(env, platform, uid);
}
/** Do not send a token to a lookalike directory created by another user under /tmp. */
function checkLocalEndpoint(endpoint) {
    if (process.platform !== 'darwin')
        return;
    if (Buffer.byteLength(endpoint) > 103)
        throw new Error('WMUX_PIPE exceeds the macOS Unix socket path limit');
    const dir = path_1.default.dirname(endpoint);
    if (dir !== getPipeSocketDir())
        return; // User-selected bridge.
    const stat = fs_1.default.lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
        throw new Error('Unsafe wmux socket directory');
    }
    const socket = fs_1.default.lstatSync(endpoint);
    if (!socket.isSocket() || socket.uid !== stat.uid)
        throw new Error('Unsafe wmux socket');
}
