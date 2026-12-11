#!/bin/sh
set -eu

REPO="AkaraChen/cc-remote"
INSTALL_DIR="${CC_REMOTE_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${CC_REMOTE_VERSION:-latest}"

fail() {
  printf 'cc-remote installer: %s\n' "$1" >&2
  exit 1
}

detect_os() {
  case "$(uname -s)" in
    Linux) printf 'linux' ;;
    Darwin) printf 'darwin' ;;
    MINGW*|MSYS*|CYGWIN*)
      fail "Windows detected; run in PowerShell instead: irm https://raw.githubusercontent.com/${REPO}/main/installer.ps1 | iex"
      ;;
    *) fail "unsupported OS: $(uname -s)" ;;
  esac
}

detect_arch() {
  os="$1"
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) arch="x64" ;;
    aarch64|arm64) arch="arm64" ;;
    *) fail "unsupported architecture: $arch" ;;
  esac
  if [ "$os" = "darwin" ] && [ "$arch" = "x64" ]; then
    if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = "1" ]; then
      arch="arm64"
    fi
  fi
  printf '%s' "$arch"
}

download() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    fail "curl or wget is required to download cc-remote"
  fi
}

sha256_file() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{ print tolower($1) }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{ print tolower($1) }'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{ print tolower($NF) }'
  else
    fail "no SHA256 tool found (need sha256sum, shasum, or openssl)"
  fi
}

OS="$(detect_os)"
ARCH="$(detect_arch "$OS")"
ASSET="cc-remote-${OS}-${ARCH}"

if [ -n "${CC_REMOTE_DOWNLOAD_BASE_URL:-}" ]; then
  BASE_URL="${CC_REMOTE_DOWNLOAD_BASE_URL%/}"
elif [ "$VERSION" = "latest" ]; then
  BASE_URL="https://github.com/${REPO}/releases/latest/download"
else
  case "$VERSION" in
    v*) TAG="$VERSION" ;;
    *) TAG="v$VERSION" ;;
  esac
  BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
fi

TMP_DIR="$(mktemp -d)"
STAGE=""
cleanup() {
  rm -rf "$TMP_DIR"
  if [ -n "$STAGE" ] && [ -e "$STAGE" ]; then
    rm -f "$STAGE"
  fi
}
trap cleanup EXIT INT TERM

printf 'Downloading %s...\n' "$ASSET"
download "${BASE_URL}/${ASSET}" "${TMP_DIR}/${ASSET}"
download "${BASE_URL}/SHA256SUMS" "${TMP_DIR}/SHA256SUMS"

EXPECTED_SHA="$(awk -v f="$ASSET" '$2 == f || $2 == "*"f { print tolower($1); exit }' "${TMP_DIR}/SHA256SUMS")"
if [ -z "$EXPECTED_SHA" ]; then
  fail "no SHA256 checksum found for ${ASSET} in SHA256SUMS"
fi

ACTUAL_SHA="$(sha256_file "${TMP_DIR}/${ASSET}")"
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  fail "SHA256 mismatch for ${ASSET} (expected ${EXPECTED_SHA}, got ${ACTUAL_SHA})"
fi
printf 'Verified SHA256 (%s)\n' "$ACTUAL_SHA"

INSTALL_DIR="${INSTALL_DIR%/}"
mkdir -p "$INSTALL_DIR"
TARGET="${INSTALL_DIR}/cc-remote"
if [ -e "$TARGET" ]; then
  ACTION="Updated"
else
  ACTION="Installed"
fi

STAGE="$(mktemp "${INSTALL_DIR}/.cc-remote.tmp.XXXXXX")"
cp "${TMP_DIR}/${ASSET}" "$STAGE"
chmod 755 "$STAGE"
mv -f "$STAGE" "$TARGET"
STAGE=""

printf '%s %s\n' "$ACTION" "$TARGET"

case ":${PATH:-}:" in
  *":${INSTALL_DIR}:"*|*":${INSTALL_DIR}/:"*)
    ;;
  *)
    printf '\nNote: %s is not in your PATH.\n' "$INSTALL_DIR"
    case "${SHELL:-}" in
      */zsh)
        printf 'Add it to ~/.zshrc:\n  export PATH="%s:$PATH"\n' "$INSTALL_DIR"
        ;;
      */bash)
        printf 'Add it to ~/.bashrc:\n  export PATH="%s:$PATH"\n' "$INSTALL_DIR"
        ;;
      */fish)
        printf 'Add it to fish:\n  fish_add_path "%s"\n' "$INSTALL_DIR"
        ;;
      *)
        printf 'Add it to your shell profile:\n  export PATH="%s:$PATH"\n' "$INSTALL_DIR"
        ;;
    esac
    ;;
esac
