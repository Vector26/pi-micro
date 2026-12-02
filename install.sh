#!/usr/bin/env bash
# pi-micro installer.
#   curl -fsSL https://raw.githubusercontent.com/Vector26/pi-micro/main/install.sh | bash
# Clones (or updates) pi-micro into ~/.local/share/pi-micro and links `pi-micro` and `pi-micro-sandbox`
# into ~/.local/bin. Installs pi 0.67.1 with npm only when no pi is installed; an existing pi of another
# version is left alone unless PI_MICRO_INSTALL_PI=1. Re-run it to update.
# Env: PI_MICRO_HOME (install folder), PI_MICRO_BIN (link folder), PI_MICRO_REPO (git URL).
set -euo pipefail

REPO="${PI_MICRO_REPO:-https://github.com/Vector26/pi-micro.git}"
DIR="${PI_MICRO_HOME:-$HOME/.local/share/pi-micro}"
BIN="${PI_MICRO_BIN:-$HOME/.local/bin}"
PI_VERSION=0.67.1

say() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mwarning:\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }

command -v git >/dev/null || die "git is needed"
command -v node >/dev/null || die "Node.js >= 20.6 is needed (https://nodejs.org, or nvm)"
command -v docker >/dev/null || die "Docker is needed: pi-micro runs every tool call in a sandbox container"
docker info >/dev/null 2>&1 || die "Docker is installed but not usable as $(id -un): start it, or add yourself to the docker group"

# pi itself
have="$(pi --version 2>&1 | tail -1 || true)" # pi prints its version on stderr
command -v pi >/dev/null || have=""
if [ "$have" = "$PI_VERSION" ]; then
	say "pi $PI_VERSION found"
elif [ -z "$have" ] || [ "${PI_MICRO_INSTALL_PI:-0}" = 1 ]; then
	say "installing pi $PI_VERSION (npm, global)"
	npm install -g "@mariozechner/pi-coding-agent@$PI_VERSION"
else
	warn "pi $have is installed; pi-micro is built and tested on $PI_VERSION. Re-run with PI_MICRO_INSTALL_PI=1 to switch."
fi

# pi-micro
if [ -d "$DIR/.git" ]; then
	say "updating $DIR"
	git -C "$DIR" pull --ff-only -q
else
	say "cloning into $DIR"
	git clone -q --depth 1 "$REPO" "$DIR"
fi
mkdir -p "$BIN"
ln -sfn "$DIR/bin/pi-micro" "$BIN/pi-micro"
ln -sfn "$DIR/bin/pi-micro-sandbox" "$BIN/pi-micro-sandbox"
say "linked pi-micro and pi-micro-sandbox into $BIN"

bash "$DIR/scripts/node22.sh" >/dev/null 2>&1 || warn "Node >= 22.18 not found: pi-micro works, but pi-micro-sandbox and the tests need it"
case ":$PATH:" in
*":$BIN:"*) ;;
*) warn "$BIN is not on your PATH: echo 'export PATH=\"$BIN:\$PATH\"' >> ~/.bashrc" ;;
esac

cat <<EOF

  pi-micro is installed. Point it at a model, then run it inside a project folder:

    ollama pull qwen2.5:7b
    cd my-project && PI_MICRO_PROVIDER=ollama PI_MICRO_MODEL=qwen2.5:7b pi-micro

  The default is an OpenAI-compatible server (llama-server) at 127.0.0.1:8081;
  models live in $DIR/agent/models.json.

EOF
