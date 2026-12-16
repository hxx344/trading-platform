#!/usr/bin/env bash
# The one-line command authenticates this exact script before Bash sees it.
# Keep stdin available for the installer and never execute a file from the working directory.
set -euo pipefail
RELEASE_PUBLIC_KEY='MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEVkaGwObWWyj9ZEacgtbVw5P/bsgi4lz4zTBMuPI8nNN3h9nQ8IWdHwS0thFPiixHvrGjHh0Tc0Pi0oD1c34g2g=='
name=${1:-}
case "$name" in
  install.sh|install-watch.sh|install-mev-worker.sh) shift ;;
  *) echo '请指定受支持的安装器。' >&2; exit 2 ;;
esac
umask 077
work=$(mktemp -d /tmp/tp-bootstrap.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
base=https://github.com/hxx344/trading-platform/releases
fetch() {
  curl -qfsSL --proto '=https' --proto-redir '=https' --tlsv1.2 --max-time 60 --retry 2 --retry-max-time 120 "$base/$1/$2" -o "$work/$2"
}
if ! command -v openssl >/dev/null; then
  command -v apt-get >/dev/null || { echo '需要安装 openssl。' >&2; exit 1; }
  sudo apt-get update -qq </dev/null
  sudo apt-get install -y -qq openssl </dev/null
fi
fetch latest/download SHA256SUMS
fetch latest/download SHA256SUMS.sig
[[ $(stat -c %s "$work/SHA256SUMS.sig") -le 72 ]] || { echo '发布签名长度异常。' >&2; exit 1; }
printf '%s' "$RELEASE_PUBLIC_KEY" | base64 -d >"$work/public.der"
openssl dgst -sha256 -keyform DER -verify "$work/public.der" -signature "$work/SHA256SUMS.sig" "$work/SHA256SUMS"
read -r header <"$work/SHA256SUMS"
[[ $header =~ ^#\ hxx344/trading-platform\ (v[0-9]+\.[0-9]+\.[0-9]+)\ [a-f0-9]{40}$ ]] || { echo '签名清单来源或版本无效。' >&2; exit 1; }
tag=${BASH_REMATCH[1]}
expected=$(awk -v file="$name" '$2 == file {print $1}' "$work/SHA256SUMS")
[[ $expected =~ ^[0-9a-f]{64}$ ]] || { echo '签名清单缺少唯一的安装器摘要。' >&2; exit 1; }
fetch "download/$tag" "$name"
(cd "$work" && printf '%s  %s\n' "$expected" "$name" | sha256sum --check -)
# Preserve the verified installer for later configuration commands. Do not follow a local symlink.
cp "$work/$name" "$work/copy"
mv -fT -- "$work/copy" "./$name"
# Configuration-only main commands intentionally stay on the currently installed release.
if [[ $name != install.sh || $# == 0 ]]; then
  pinned=(--latest-version "$tag")
  for option in "$@"; do
    case "$option" in --version|--package|--source) pinned=(); break ;; esac
  done
  set -- "${pinned[@]}" "$@"
fi
sudo bash "$work/$name" "$@"
