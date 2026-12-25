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
declare -A release_hashes=()
tag=''
verify_release_manifest() {
  local dir=$1 LC_ALL=C line entry
  local header='^# hxx344/trading-platform (v[0-9]+\.[0-9]+\.[0-9]+) [0-9a-f]{40}$'
  local row='^([0-9a-f]{64}) [ *]([A-Za-z0-9][A-Za-z0-9._-]*)$'
  # P-256 的 DER 签名不超过 72 字节，拒绝验证器可能忽略的尾部数据。
  [[ $(stat -c %s -- "$dir/SHA256SUMS.sig") -le 72 ]] || { echo '发布签名长度异常。' >&2; exit 1; }
  printf '%s\n' '-----BEGIN PUBLIC KEY-----' "$RELEASE_PUBLIC_KEY" '-----END PUBLIC KEY-----' >"$dir/release.pem"
  openssl dgst -sha256 -verify "$dir/release.pem" -signature "$dir/SHA256SUMS.sig" "$dir/SHA256SUMS" >/dev/null ||
    { echo 'SHA256SUMS 发布签名校验失败。' >&2; exit 1; }
  # Bash 的 read 会跳过 NUL，拒绝可被不同读取器解析成不同内容的清单。
  if IFS= read -r -d '' _ <"$dir/SHA256SUMS"; then echo '发布清单含非法字符。' >&2; exit 1; fi
  {
    IFS= read -r line || { echo '发布清单缺少版本。' >&2; exit 1; }
    [[ $line =~ $header ]] || { echo '发布清单的仓库、版本或提交格式不正确。' >&2; exit 1; }
    tag=${BASH_REMATCH[1]}
    while IFS= read -r line || [[ -n $line ]]; do
      [[ $line =~ $row ]] || { echo '发布清单的摘要格式不正确。' >&2; exit 1; }
      entry=${BASH_REMATCH[2]}
      [[ -z ${release_hashes[$entry]:-} ]] || { echo "发布清单的文件名重复：$entry" >&2; exit 1; }
      release_hashes[$entry]=${BASH_REMATCH[1]}
    done
  } <"$dir/SHA256SUMS"
}
verify_release_manifest "$work"
expected=${release_hashes[$name]:-}
[[ -n $expected ]] || { echo '签名清单缺少唯一的安装器摘要。' >&2; exit 1; }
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
