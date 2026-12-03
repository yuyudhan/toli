/**
 * The variables that point a tmux client at the server of the pane it runs in: with `TMUX` set, tmux uses that socket
 * and ignores `TMUX_TMPDIR`, so a child that inherits it from the user's pane and runs `tmux kill-server` kills the
 * user's server and every session in it (T4905). A process toli starts for a jawan, a headless lead turn or a job run
 * gets them unset (`NO_USER_TMUX` over its environment): Bun's spawn leaves an undefined variable out.
 */
export const NO_USER_TMUX = { TMUX: undefined, TMUX_PANE: undefined } as const;
