# Corevelos Codex CLI shell defaults (no secrets stored).
export CODEX_HOME="${CODEX_HOME:-${HOME:-/root}/.codex}"
case ":${PATH}:" in
  *:/usr/local/bin:*) ;;
  *) export PATH="/usr/local/bin:${PATH}" ;;
esac
