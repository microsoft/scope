#!/usr/bin/env bash
# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.
#
# Build/load Scope images and install the opt-in local Helm profile on Kind.
# Creates a new isolated cluster unless --reuse-cluster is explicitly supplied.
# Never reads .env, Azure or provider credentials.
#
# Usage: scripts/kind-up.sh --name NAME --kubeconfig /absolute/path [options]
#   --provider docker|podman  Container engine (default: docker)
#   --image-tag TAG          Local image tag (default: unique timestamp)
#   --npm-registry URL       HTTPS npm registry for image builds (default:
#                            https://registry.npmjs.org; no credentials in URL)
#   --skip-build             Load existing images; requires --image-tag
#   --reuse-cluster          Deploy to an existing named Kind cluster; requires
#                            its existing kubeconfig, verified before any build
#   --help                   Show this help
#
# Kubeconfigs are never overwritten. On failure the cluster is left intact for
# inspection; no automatic deletion, pruning, runtime restart or VM resizing.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAME=""
KUBECONFIG_PATH=""
PROVIDER="docker"
IMAGE_TAG=""
SKIP_BUILD=false
REUSE_CLUSTER=false
NPM_REGISTRY="https://registry.npmjs.org"

die() { printf 'error: %s\n' "$1" >&2; exit 1; }
usage() { sed -n '2,/^[^#]/s/^# \{0,1\}//p' "${BASH_SOURCE[0]}"; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --name|--kubeconfig|--provider|--image-tag|--npm-registry)
      [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 requires a value"
      case "$1" in
        --name) NAME="$2" ;;
        --kubeconfig) KUBECONFIG_PATH="$2" ;;
        --provider) PROVIDER="$2" ;;
        --image-tag) IMAGE_TAG="$2" ;;
        --npm-registry) NPM_REGISTRY="$2" ;;
      esac
      shift 2 ;;
    --skip-build) SKIP_BUILD=true; shift ;;
    --reuse-cluster) REUSE_CLUSTER=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
done

[[ "$NAME" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] && [ "${#NAME}" -le 40 ] ||
  die "--name must be a DNS label of 1-40 characters"
case "$KUBECONFIG_PATH" in
  /*) ;;
  *) die "--kubeconfig must be an explicit absolute path, not the global kubeconfig" ;;
esac
if [ "$REUSE_CLUSTER" = true ]; then
  [ -f "$KUBECONFIG_PATH" ] && [ -r "$KUBECONFIG_PATH" ] && [ ! -L "$KUBECONFIG_PATH" ] ||
    die "--reuse-cluster requires an existing readable, non-symlink kubeconfig"
else
  [ ! -e "$KUBECONFIG_PATH" ] && [ ! -L "$KUBECONFIG_PATH" ] ||
    die "refusing to overwrite existing kubeconfig: $KUBECONFIG_PATH"
fi
case "$PROVIDER" in docker|podman) ;; *) die "--provider must be docker or podman" ;; esac
if [ "$SKIP_BUILD" = true ] && [ -z "$IMAGE_TAG" ]; then
  die "--skip-build requires --image-tag for the previously built local images"
fi
IMAGE_TAG="${IMAGE_TAG:-kind-$(date +%Y%m%d%H%M%S)}"
[[ "$IMAGE_TAG" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$ ]] && [ "${#IMAGE_TAG}" -le 120 ] ||
  die "--image-tag must be a valid container tag of at most 120 characters"
case "$NPM_REGISTRY" in
  https://?*) ;;
  *) die "--npm-registry must be an HTTPS URL without credentials, query or fragment" ;;
esac
case "$NPM_REGISTRY" in
  *'@'*|*'?'*|*'#'*|*\\*|*[[:space:]]*)
    die "--npm-registry must be an HTTPS URL without credentials, query or fragment" ;;
esac
REGISTRY_AUTHORITY="${NPM_REGISTRY#https://}"
[ -n "${REGISTRY_AUTHORITY%%/*}" ] || die "--npm-registry must include a hostname"
NPM_REGISTRY="${NPM_REGISTRY%/}"
for bin in kind kubectl helm "$PROVIDER"; do
  command -v "$bin" >/dev/null 2>&1 || die "$bin is required on PATH"
done

# Select only this process's provider/connection; never change engine defaults.
export KIND_EXPERIMENTAL_PROVIDER="$PROVIDER"
CLUSTERS="$(kind get clusters)"
CLUSTER_EXISTS=false
if printf '%s\n' "$CLUSTERS" | grep -Fxq -- "$NAME"; then CLUSTER_EXISTS=true; fi
if [ "$REUSE_CLUSTER" = true ] && [ "$CLUSTER_EXISTS" = false ]; then
  die "--reuse-cluster requires an existing Kind cluster: $NAME"
elif [ "$REUSE_CLUSTER" = false ] && [ "$CLUSTER_EXISTS" = true ]; then
  die "Kind cluster already exists: $NAME; choose a new name (no cluster was changed)"
fi
"$PROVIDER" info >/dev/null
KUBE=(kubectl --kubeconfig "$KUBECONFIG_PATH" --context "kind-$NAME")
if [ "$REUSE_CLUSTER" = true ]; then
  # A context name alone cannot prove this kubeconfig targets the selected
  # local cluster. Compare its API endpoint and CA with Kind's own configuration.
  CONNECTION='{.clusters[0].cluster.server}{"\n"}{.clusters[0].cluster.certificate-authority-data}'
  EXPECTED_CONNECTION="$(kind get kubeconfig --name "$NAME" |
    kubectl --kubeconfig /dev/stdin --context "kind-$NAME" config view --raw --minify -o "jsonpath=$CONNECTION")"
  ACTUAL_CONNECTION="$("${KUBE[@]}" config view --raw --minify -o "jsonpath=$CONNECTION")"
  [ -n "$EXPECTED_CONNECTION" ] && [ "$EXPECTED_CONNECTION" = "$ACTUAL_CONNECTION" ] ||
    die "kubeconfig does not match Kind cluster $NAME (API endpoint and CA must match)"
  "${KUBE[@]}" wait --for=condition=Ready nodes --all --timeout=120s
else
  umask 077
  mkdir -p "$(dirname "$KUBECONFIG_PATH")"
  kind create cluster --name "$NAME" --kubeconfig "$KUBECONFIG_PATH" --wait 120s
fi
ARCH="$("${KUBE[@]}" get nodes -o 'jsonpath={.items[0].status.nodeInfo.architecture}')"
case "$ARCH" in amd64|arm64) ;; *) die "unsupported Kind node architecture: $ARCH" ;; esac
printf '\nDeploying Scope to Kind %s with image tag %s (linux/%s)\n' "$NAME" "$IMAGE_TAG" "$ARCH"

REGISTRY="localhost/scope"
IMAGES=("$REGISTRY/scope-api:builder-$IMAGE_TAG")
if [ "$SKIP_BUILD" = false ]; then
  "$PROVIDER" build --platform "linux/$ARCH" --target builder \
    --build-arg "NPM_CONFIG_REGISTRY=$NPM_REGISTRY" \
    -f "$REPO_ROOT/apps/api/Dockerfile" -t "${IMAGES[0]}" "$REPO_ROOT"
fi
for component in api portal judge token-manager scheduler report-generator; do
  directory="apps/$component"
  [ "$component" != report-generator ] || directory="apps/workers/report-generator"
  image="$REGISTRY/scope-$component:$IMAGE_TAG"
  if [ "$SKIP_BUILD" = false ]; then
    "$PROVIDER" build --platform "linux/$ARCH" \
      --build-arg "NPM_CONFIG_REGISTRY=$NPM_REGISTRY" \
      -f "$REPO_ROOT/$directory/Dockerfile" -t "$image" "$REPO_ROOT"
  fi
  IMAGES+=("$image")
done
for image in "${IMAGES[@]}"; do
  image_arch="$("$PROVIDER" image inspect --format '{{.Architecture}}' "$image")"
  [ "$image_arch" = "$ARCH" ] || die "$image is $image_arch; Kind requires $ARCH"
done
kind load docker-image --name "$NAME" "${IMAGES[@]}"

# A failed/timed-out Helm operation can leave its migration Job running.
# A new image tag must not start a second, unlocked migration concurrently.
ACTIVE_MIGRATIONS="$("${KUBE[@]}" -n scope-local get jobs \
  -l app.kubernetes.io/component=db-migrate \
  -o 'jsonpath={range .items[?(@.status.active>0)]}{.metadata.name}{"\n"}{end}')"
[ -z "$ACTIVE_MIGRATIONS" ] ||
  die "migration Job still active: $ACTIVE_MIGRATIONS; wait for it to finish before upgrading"

helm upgrade --install scope "$REPO_ROOT/deploy/helm/scope" \
  --kubeconfig "$KUBECONFIG_PATH" --kube-context "kind-$NAME" \
  --namespace scope-local --create-namespace \
  --reset-then-reuse-values \
  -f "$REPO_ROOT/deploy/helm/scope/values-kind.yaml" \
  --set-string "global.imageTag=$IMAGE_TAG" \
  --wait --wait-for-jobs --timeout 15m
"${KUBE[@]}" -n scope-local get pods

printf '\nLocal Scope installed. In separate terminals (loopback only):\n'
printf 'kubectl --kubeconfig %q --context %q -n scope-local port-forward --address 127.0.0.1 svc/scope-portal 5100:80\n' "$KUBECONFIG_PATH" "kind-$NAME"
printf 'kubectl --kubeconfig %q --context %q -n scope-local port-forward --address 127.0.0.1 svc/api 3100:80\n' "$KUBECONFIG_PATH" "kind-$NAME"
printf 'Portal: http://127.0.0.1:5100  API: http://127.0.0.1:3100/ready\n'
