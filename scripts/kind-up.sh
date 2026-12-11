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
#   --full                   Include local Entra sign-in, both Linux coding
#                            workers, HAR gateway, post-processing and scanners
#   --help                   Show this help
#
# New clusters publish the Portal, API and local Entra on the host's loopback
# (127.0.0.1:5100, 3100 and 8443) through fixed node ports, so no kubectl
# port-forward is needed and access survives pod replacement. Kind cannot add
# port mappings later: reused clusters created without them keep port-forwards.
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
FULL=false
AUTH=false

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
    --full) FULL=true; shift ;;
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
# Loopback host port -> node port for each Service in values.yaml
# `local.nodePorts`, as <values key>:<host port>:<node port>.
HOST_PORTS=(portal:5100:30100 api:3100:30101 entra:8443:30443)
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
  # Kind cannot remap ports later, so fail before creating anything if a host
  # port is taken (often by an earlier kubectl port-forward). Best effort:
  # without lsof, Kind reports the conflict itself.
  if command -v lsof >/dev/null 2>&1; then
    for mapping in "${HOST_PORTS[@]}"; do
      IFS=: read -r _ host_port _ <<< "$mapping"
      if lsof -nP -iTCP:"$host_port" -sTCP:LISTEN >/dev/null 2>&1; then
        die "host port $host_port is already in use (for example by an earlier kubectl port-forward); free it before creating the cluster"
      fi
    done
  fi
  umask 077
  mkdir -p "$(dirname "$KUBECONFIG_PATH")"
  # Loopback-only mappings: the node ports are never published on other
  # host interfaces.
  {
    printf 'kind: Cluster\napiVersion: kind.x-k8s.io/v1alpha4\nnodes:\n  - role: control-plane\n    extraPortMappings:\n'
    for mapping in "${HOST_PORTS[@]}"; do
      IFS=: read -r _ host_port node_port <<< "$mapping"
      printf '      - { containerPort: %s, hostPort: %s, listenAddress: "127.0.0.1", protocol: TCP }\n' "$node_port" "$host_port"
    done
  } | kind create cluster --name "$NAME" --kubeconfig "$KUBECONFIG_PATH" --config=- --wait 120s
fi
# Enable node ports only behind this helper's loopback-only mappings; any
# other cluster keeps ClusterIP Services and port-forward access.
NODE_PORTS=true
if [ "$REUSE_CLUSTER" = true ]; then
  for mapping in "${HOST_PORTS[@]}"; do
    IFS=: read -r _ host_port node_port <<< "$mapping"
    [ "$("$PROVIDER" port "$NAME-control-plane" "$node_port/tcp" 2>/dev/null | head -n 1)" = "127.0.0.1:$host_port" ] ||
      NODE_PORTS=false
  done
fi
ARCH="$("${KUBE[@]}" get nodes -o 'jsonpath={.items[0].status.nodeInfo.architecture}')"
case "$ARCH" in amd64|arm64) ;; *) die "unsupported Kind node architecture: $ARCH" ;; esac
# Helm reuses earlier release values, so an earlier profile's components stay
# enabled; their images must be rebuilt/loaded for the new tag too.
if [ "$FULL" = false ] && [ -n "$("${KUBE[@]}" -n scope-local get deployment scope-gateway --ignore-not-found -o name)" ]; then
  printf '\nPreserving the existing full local pipeline.\n'
  FULL=true
fi
if [ "$FULL" = true ] || [ -n "$("${KUBE[@]}" -n scope-local get deployment scope-entra-local --ignore-not-found -o name)" ]; then
  AUTH=true
fi
if [ "$AUTH" = true ]; then
  for bin in mkcert openssl; do
    command -v "$bin" >/dev/null 2>&1 || die "$bin is required for local Entra sign-in"
  done
  CERT_DIR="${DEV_CERT_DIR:-$REPO_ROOT/.certs}"
  case "$CERT_DIR" in /*) ;; *) die "DEV_CERT_DIR must be absolute" ;; esac
  DEV_CERT_DIR="$CERT_DIR" "$REPO_ROOT/scripts/ensure-dev-certs.sh"
  CERT_REVISION="$(openssl x509 -in "$CERT_DIR/entra-local.pem" -noout -fingerprint -sha256 | cut -d= -f2 | tr -d ':')"
  "${KUBE[@]}" create namespace scope-local --dry-run=client -o yaml | "${KUBE[@]}" apply -f -
  "${KUBE[@]}" -n scope-local create secret tls scope-entra-tls \
    --cert="$CERT_DIR/entra-local.pem" --key="$CERT_DIR/entra-local-key.pem" --dry-run=client -o yaml |
    "${KUBE[@]}" apply -f -
  "${KUBE[@]}" -n scope-local create configmap scope-entra-ca \
    --from-file="rootCA.pem=$CERT_DIR/rootCA.pem" --dry-run=client -o yaml | "${KUBE[@]}" apply -f -
fi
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
    args=(--build-arg "NPM_CONFIG_REGISTRY=$NPM_REGISTRY")
    if [ "$component" = portal ] && [ "$AUTH" = true ]; then
      args+=(--build-arg VITE_AUTH_CLIENT_ID=cccccccc-0000-0000-0000-000000000001
        --build-arg VITE_AUTH_AUTHORITY=https://localhost:8443/11111111-1111-1111-1111-111111111111/v2.0
        --build-arg VITE_AUTH_KNOWN_AUTHORITIES=localhost:8443
        --build-arg VITE_AUTH_SCOPES=api://cccccccc-0000-0000-0000-000000000005/access_as_user
        --build-arg VITE_AUTH_PROTOCOL_MODE=OIDC
        --build-arg VITE_AUTH_CACHE_LOCATION=sessionStorage)
    fi
    "$PROVIDER" build --platform "linux/$ARCH" \
      "${args[@]}" \
      -f "$REPO_ROOT/$directory/Dockerfile" -t "$image" "$REPO_ROOT"
  fi
  IMAGES+=("$image")
done
# The chart's local profile (values.yaml `local`), set directly rather than
# through an overlay file: the chart ships one values.yaml.
HELM_VALUES=(--set local.enabled=true
  --set "local.nodePorts.enabled=$NODE_PORTS"
  --set-string global.namespace=scope-local
  --set-string "global.imageRegistry=$REGISTRY")
if [ "$NODE_PORTS" = true ]; then
  # Pin the node ports to this cluster's mappings, whatever the chart defaults.
  for mapping in "${HOST_PORTS[@]}"; do
    IFS=: read -r key _ node_port <<< "$mapping"
    HELM_VALUES+=(--set "local.nodePorts.$key=$node_port")
  done
fi
if [ "$FULL" = true ]; then
  COPILOT_VERSION="$(sed -n 's/^COPILOT_CLI_VERSION=//p' "$REPO_ROOT/apps/workers/coder-acp-copilot/versions.env")"
  CLAUDE_ACP="$(sed -n 's/^CLAUDE_CODE_ACP_VERSION=//p' "$REPO_ROOT/apps/workers/coder-acp-claude-code/versions.env")"
  CLAUDE_SDK="$(sed -n 's/^CLAUDE_AGENT_SDK_VERSION=//p' "$REPO_ROOT/apps/workers/coder-acp-claude-code/versions.env")"
  for version in "$COPILOT_VERSION" "$CLAUDE_ACP" "$CLAUDE_SDK"; do
    [[ "$version" =~ ^[0-9][a-zA-Z0-9.+-]*$ ]] || die "worker versions.env must contain pinned versions"
  done
  for component in coder-acp-copilot coder-acp-claude-code post-processor model-scanner-copilot model-scanner-anthropic gateway; do
    image="$REGISTRY/scope-$component:$IMAGE_TAG"
    if [ "$SKIP_BUILD" = false ]; then
      context="$REPO_ROOT"
      args=(--build-arg "NPM_CONFIG_REGISTRY=$NPM_REGISTRY")
      case "$component" in
        coder-acp-copilot)
          directory="apps/workers/$component"
          args+=(--build-arg "COPILOT_CLI_VERSION=$COPILOT_VERSION") ;;
        coder-acp-claude-code)
          directory="apps/workers/$component"
          args+=(--build-arg "CLAUDE_CODE_ACP_VERSION=$CLAUDE_ACP" --build-arg "CLAUDE_AGENT_SDK_VERSION=$CLAUDE_SDK") ;;
        post-processor) directory="apps/workers/$component" ;;
        model-scanner-*) directory="apps/model-scanners/${component#model-scanner-}" ;;
        gateway)
          directory="apps/gateway"
          context="$REPO_ROOT/$directory"
          args=(--build-arg CARGO_BUILD_JOBS=2) ;;
      esac
      "$PROVIDER" build --platform "linux/$ARCH" "${args[@]}" \
        -f "$REPO_ROOT/$directory/Dockerfile" -t "$image" "$context"
    fi
    IMAGES+=("$image")
  done
  HELM_VALUES+=(--set workers.coderAcpCopilot.enabled=true
    --set workers.coderAcpClaudeCode.enabled=true
    # The Copilot CLI needs more memory than the Azure default allows.
    --set-string workers.coderAcpCopilot.resources.requests.memory=1Gi
    --set-string workers.coderAcpCopilot.resources.limits.memory=2300Mi
    --set-string "workers.coderAcpCopilot.agentVersion=copilot-$COPILOT_VERSION"
    --set-string "workers.coderAcpClaudeCode.agentVersion=claude-agent-acp-$CLAUDE_ACP-sdk-$CLAUDE_SDK"
    --set gateway.enabled=true
    --set workers.postProcessor.enabled=true
    --set modelScanners.copilot.enabled=true
    --set modelScanners.anthropic.enabled=true)
fi
if [ "$AUTH" = true ]; then
  image="$REGISTRY/scope-entra-local:$IMAGE_TAG"
  if [ "$SKIP_BUILD" = false ]; then
    "$PROVIDER" build --platform "linux/$ARCH" \
      -f "$REPO_ROOT/scripts/kind/Dockerfile.entra-local" -t "$image" "$REPO_ROOT/scripts/kind"
  fi
  IMAGES+=("$image")
  # Pin everything the helper staged or baked into the Portal build above, so
  # reused release values cannot drift from them.
  HELM_VALUES+=(--set local.entra.enabled=true
    --set portal.authEnabled=true
    --set-string "local.entra.image.registry=$REGISTRY"
    --set-string local.entra.image.repository=scope-entra-local
    --set-string "local.entra.image.tag=$IMAGE_TAG"
    --set-string "local.entra.certRevision=$CERT_REVISION"
    --set-string local.entra.tlsSecretName=scope-entra-tls
    --set-string local.entra.caConfigMapName=scope-entra-ca
    --set-string local.entra.publicOrigin=https://localhost:8443
    --set-string local.entra.tenantId=11111111-1111-1111-1111-111111111111
    --set-string "portal.image.tag=$IMAGE_TAG")
fi
for image in "${IMAGES[@]}"; do
  image_arch="$("$PROVIDER" image inspect --format '{{.Architecture}}' "$image")"
  [ "$image_arch" = "$ARCH" ] || die "$image is $image_arch; Kind requires $ARCH"
done
# Bound each export to one image: a small Portal update must not repackage
# the complete, multi-gigabyte worker toolchain through Podman's remote API.
for image in "${IMAGES[@]}"; do
  kind load docker-image --name "$NAME" "$image"
done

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
  "${HELM_VALUES[@]}" \
  --set-string "global.imageTag=$IMAGE_TAG" \
  --wait --wait-for-jobs --timeout 15m
if [ "$FULL" = true ]; then
  for component in coder-acp-copilot coder-acp-claude-code; do
    "${KUBE[@]}" -n scope-local exec -i "deploy/scope-$component" -- \
      env "SCOPE_LOCAL_IMAGE_TAG=$IMAGE_TAG" node - \
      < "$REPO_ROOT/scripts/kind/register-local-agent.cjs"
  done
  printf '\nModel scanner CronJobs are suspended until you register your provider keys.\n'
fi
"${KUBE[@]}" -n scope-local get pods

if [ "$NODE_PORTS" = true ]; then
  printf '\nLocal Scope installed on stable loopback URLs (no port-forward needed):\n'
  printf 'Portal: http://127.0.0.1:5100  API: http://127.0.0.1:3100/ready\n'
  if [ "$AUTH" = true ]; then
    printf 'Local Entra: https://localhost:8443 (seeded test accounts only; no Microsoft account)\n'
  fi
else
  printf '\nLocal Scope installed. This cluster has no loopback port mappings (recreate\n'
  printf 'it with this helper for stable URLs), so run these in separate terminals:\n'
  printf 'kubectl --kubeconfig %q --context %q -n scope-local port-forward --address 127.0.0.1 svc/scope-portal 5100:80\n' "$KUBECONFIG_PATH" "kind-$NAME"
  printf 'kubectl --kubeconfig %q --context %q -n scope-local port-forward --address 127.0.0.1 svc/api 3100:80\n' "$KUBECONFIG_PATH" "kind-$NAME"
  printf 'Portal: http://127.0.0.1:5100  API: http://127.0.0.1:3100/ready\n'
  if [ "$AUTH" = true ]; then
    printf 'kubectl --kubeconfig %q --context %q -n scope-local port-forward --address 127.0.0.1 svc/entra-local 8443:8443\n' "$KUBECONFIG_PATH" "kind-$NAME"
    printf 'Local Entra: https://localhost:8443 (seeded test accounts only; no Microsoft account)\n'
  fi
fi
