#!/usr/bin/env bash
# Sourced by the installation tests. Keep each key outside the packaged source, release
# directory, download cache and HTTP root. The caller removes its private fixture on exit.
ci_init_signer() {
  ci_fixture=$(realpath -- "$1")
  ci_signing_key="$ci_fixture/signing/key.pem"
  (
    umask 077
    mkdir "$ci_fixture/signing"
    openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:prime256v1 -out "$ci_signing_key"
  )
  ci_public_key=$(openssl pkey -in "$ci_signing_key" -pubout -outform DER | openssl base64 -A)
  [[ -n $ci_public_key ]]
}

# Replace only the pinned key in the isolated copies, including the helper inside the tarball.
ci_pin_fixture_key() {
  local file
  for file in "$@"; do
    [[ $(realpath -- "$file") == "$ci_fixture/"* ]] || return 1
    sed -i -E "s|^((export const )?RELEASE_PUBLIC_KEY *= *)'[^']+'|\1'$ci_public_key'|" "$file"
    grep -Fq "'$ci_public_key'" "$file" || return 1
  done
}

# package.sh already supplies the five digests. Smaller releases provide their file list here.
ci_sign_release() {
  local dir=$1 tag=$2
  shift 2
  [[ $(realpath -- "$dir") == "$ci_fixture/"* && $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
  if (( $# )); then (cd "$dir" && sha256sum -- "$@" >SHA256SUMS); fi
  sed -i "1i# hxx344/trading-platform $tag 0123456789abcdef0123456789abcdef01234567" "$dir/SHA256SUMS"
  openssl dgst -sha256 -sign "$ci_signing_key" -out "$dir/SHA256SUMS.sig" "$dir/SHA256SUMS"
}
