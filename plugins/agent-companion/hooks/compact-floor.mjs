// Removed in 0.36.18: no-op module. The main-session compact floor (option main_compact_floor_tokens) showed
// no measured benefit and was switched off. hooks.json now lists hooks/prompt-cache-bridge.mjs as its module;
// this file stays only so a session that started on an earlier version and still loads it gets a module that
// registers nothing, never an error. The option is still accepted and ignored.
export const register = () => {};
