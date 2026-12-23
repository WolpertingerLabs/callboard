/**
 * Reserved env keys: variables the daemon, Node, the system's libraries or a
 * child process read for themselves.
 *
 * A caller's secrets live in `<PREFIX>_<NAME>`, and an `env` mapping can name
 * any variable, so some alias and secret name together spell a variable that
 * isn't a secret at all (caller `log`, secret `LEVEL`). Those are never a
 * caller's: envKeyBlockedFor() and isEnvKeyBlockedFor() (config.ts) block
 * every one for every caller, so nobody resolves, reports, sets or deletes
 * it, on the agent path or the operator's, and deleting a caller leaves it.
 *
 * Exact names, so that a caller called `auth` or `node` keeps its ordinary
 * secrets (`AUTH_GITHUB_TOKEN`). A whole namespace is reserved only where its
 * reader accepts names we can't list; a caller called `tunnel` can hold no
 * secret in .env at all, and is told so.
 *
 * Add every variable the daemon or CLI reads directly:
 * reserved-env-keys.test.ts scans the source and fails until it's here.
 */

const RESERVED = new Set([
  // Drawlatch's own.
  'AUTH_PASSWORD_HASH',
  'AUTH_PASSWORD_SALT',
  'DRAWLATCH_HOST',
  'DRAWLATCH_LOCAL_CALLER_ALIAS',
  'DRAWLATCH_LOCAL_CALLER_CONNECTIONS',
  'DRAWLATCH_LOCAL_CALLER_KEYS_DIR',
  'DRAWLATCH_LOG_FILE',
  'DRAWLATCH_PORT',
  'DRAWLATCH_TUNNEL',
  'DRAWLATCH_TUNNEL_URL',
  'LOG_LEVEL',
  'MCP_CONFIG_DIR',
  'MCP_KEY_ALIAS',
  'OP_SERVICE_ACCOUNT_TOKEN',
  'SESSION_COOKIE_NAME',

  // Node and its bundled libraries (`node --help`, "Environment variables").
  'FORCE_COLOR',
  'NODE_CHANNEL_FD',
  'NODE_CHANNEL_SERIALIZATION_MODE',
  'NODE_COMPILE_CACHE',
  'NODE_COMPILE_CACHE_PORTABLE',
  'NODE_DEBUG',
  'NODE_DEBUG_NATIVE',
  'NODE_DISABLE_COLORS',
  'NODE_DISABLE_COMPILE_CACHE',
  'NODE_ENV',
  'NODE_EXTRA_CA_CERTS',
  'NODE_ICU_DATA',
  'NODE_NO_WARNINGS',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_PENDING_DEPRECATION',
  'NODE_PENDING_PIPE_INSTANCES',
  'NODE_PRESERVE_SYMLINKS',
  'NODE_PRESERVE_SYMLINKS_MAIN',
  'NODE_REDIRECT_WARNINGS',
  'NODE_REPL_EXTERNAL_MODULE',
  'NODE_REPL_HISTORY',
  'NODE_SKIP_PLATFORM_CHECK',
  'NODE_TEST_CONTEXT',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_UNIQUE_ID',
  'NODE_USE_ENV_PROXY',
  'NODE_USE_SYSTEM_CA',
  'NODE_V8_COVERAGE',
  'NO_COLOR',
  'OPENSSL_CONF',
  'OPENSSL_ENGINES',
  'OPENSSL_MODULES',
  'SSLKEYLOGFILE',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'UV_THREADPOOL_SIZE',
  'UV_USE_IO_URING',

  // Proxies (compared in upper case, so http_proxy too).
  'ALL_PROXY',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',

  // The system: shells, libc, the loader. The ones without a `_` can only be
  // named by an `env` mapping.
  'BASH_ENV',
  'COMSPEC',
  'ENV',
  'GCONV_PATH',
  'GLIBC_TUNABLES',
  'HOME',
  'HOSTALIASES',
  'IFS',
  'LANG',
  'LANGUAGE',
  'LC_ADDRESS',
  'LC_ALL',
  'LC_COLLATE',
  'LC_CTYPE',
  'LC_IDENTIFICATION',
  'LC_MEASUREMENT',
  'LC_MESSAGES',
  'LC_MONETARY',
  'LC_NAME',
  'LC_NUMERIC',
  'LC_PAPER',
  'LC_TELEPHONE',
  'LC_TIME',
  'LOCALDOMAIN',
  'LOCPATH',
  'LOGNAME',
  'NLSPATH',
  'PATH',
  'PATHEXT',
  'PWD',
  'RES_OPTIONS',
  'SHELL',
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'TZ',
  'TZDIR',
  'USER',
  'USERPROFILE',
  'WINDIR',
  'XDG_CONFIG_HOME',
  'XDG_RUNTIME_DIR',

  // The ws package
  'WS_NO_BUFFER_UTIL',
  'WS_NO_UTF_8_VALIDATE',
]);

const RESERVED_NAMESPACES = [
  'DOTENV_', // dotenv's own options, read whenever .env is loaded
  'DYLD_', // the dynamic loader (macOS)
  'LD_', // the dynamic loader (Linux)
  'TUNNEL_', // cloudflared: every flag it has can be set as TUNNEL_*
];

/** Whether `key` is never a caller's secret. Ignores letter case, as Windows does. */
export function isReservedEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return RESERVED.has(upper) || RESERVED_NAMESPACES.some((ns) => upper.startsWith(ns));
}
