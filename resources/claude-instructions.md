# wmux

This session is running inside wmux.

- Respect explicit tool choices.
- For user-visible browsing, use `wmux browser open <url>` to create a new tab. For invisible checks, use your normal tools.
- Before browser automation, read `wmux help browser`. Target existing tabs by their full browser `surfaceId` from `wmux browser list`, never by focus.
- Show documents for user review with `wmux markdown <file>`.
- Respect pane locks; don't work around them.
- Delegated workers return questions and results to their parent. Don't open UI unless explicitly delegated.
- Use `wmux help <command>` for details.
