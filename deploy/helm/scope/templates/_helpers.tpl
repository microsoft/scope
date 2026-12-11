{{/*
Chart base name.
*/}}
{{- define "scope.name" -}}
{{- .Chart.Name -}}
{{- end -}}

{{/*
Fully qualified app name, used as a prefix for resource names.
*/}}
{{- define "scope.fullname" -}}
{{- .Release.Name -}}
{{- end -}}

{{/*
Common labels applied to every resource.
*/}}
{{- define "scope.labels" -}}
app.kubernetes.io/name: {{ include "scope.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end -}}

{{/*
Selector labels for a given service (pass `component` in the calling scope's
dict, e.g. (dict "component" "api" "context" $)).
*/}}
{{- define "scope.selectorLabels" -}}
app.kubernetes.io/name: {{ include "scope.name" .context }}
app.kubernetes.io/instance: {{ .context.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{/*
Resource name for a given service component, e.g. "scope-api".
*/}}
{{- define "scope.componentName" -}}
{{- printf "%s-%s" (include "scope.fullname" .context) .component -}}
{{- end -}}

{{/*
Port the portal container listens on. The portal image's nginx.conf
(apps/portal/nginx.conf) hardcodes `listen 80;`, so this can't follow
`portal.port`, which only sets the portal Service's port in front of it.
*/}}
{{- define "scope.portalContainerPort" -}}
80
{{- end -}}

{{/*
Port of the literal "api" Service (see templates/api/service.yaml). The
portal image's nginx.conf proxies API routes to the fixed upstream
`http://api:80`, so the Service must listen on 80; `api.port` only sets the
API container's listen port behind it.
*/}}
{{- define "scope.apiServicePort" -}}
80
{{- end -}}

{{/*
In-cluster API base URL, through the "api" Service rather than `api.port`.
*/}}
{{- define "scope.apiUrl" -}}
{{- printf "http://api:%s" (include "scope.apiServicePort" .) -}}
{{- end -}}

{{/*
Fully qualified image reference, combining a registry with a service's
image.repository/tag. Per-image `.image.registry` (used by the workers and
the db-migrate job, which live on the Bicep-provisioned ACR rather than
GHCR) wins; otherwise falls back to `global.imageRegistry` (the default
distribution point for the core app services, conventionally
ghcr.io/<owner>/scope). Falls back to `global.imageTag` when `.image.tag`
is unset, and to a bare (unregistered) name when no registry applies at all.
An optional `.image.digest` takes precedence over tags.
*/}}
{{- define "scope.image" -}}
{{- $tag := .image.tag | default .context.Values.global.imageTag -}}
{{- $version := printf ":%s" $tag -}}
{{- if .image.digest -}}
{{- $version = printf "@%s" .image.digest -}}
{{- end -}}
{{- $registry := .image.registry | default .context.Values.global.imageRegistry -}}
{{- if $registry -}}
{{- printf "%s/%s%s" $registry .image.repository $version -}}
{{- else -}}
{{- printf "%s%s" .image.repository $version -}}
{{- end -}}
{{- end -}}

{{/*
The db-migrate Job's image tag. GHCR only publishes the api Dockerfile's
"builder" stage as "builder" (latest) and "builder-<sha>" — never a bare
<sha> or "latest" tag (see .github/workflows/publish-images.yml) — so this
can't reuse "scope.image"'s plain default-to-global.imageTag fallback.
`jobs.dbMigrate.image.tag` (empty by default) wins if explicitly set;
otherwise this derives "builder-<global.imageTag>" from whatever revision
the rest of the app is pinned to via `global.imageTag`, falling back to the
mutable "builder" tag when `global.imageTag` is still the default "latest"
(matching the one `latest`-equivalent tag GHCR actually publishes). This
keeps migrations and the application on the same revision when
`global.imageTag` is pinned to a commit SHA.
*/}}
{{- define "scope.dbMigrateTag" -}}
{{- if .Values.jobs.dbMigrate.image.tag -}}
{{- .Values.jobs.dbMigrate.image.tag -}}
{{- else if or (not .Values.global.imageTag) (eq .Values.global.imageTag "latest") -}}
{{- "builder" -}}
{{- else -}}
{{- printf "builder-%s" .Values.global.imageTag -}}
{{- end -}}
{{- end -}}

{{/*
The db-migrate Job's name: "<release>-db-migrate-<hash>", where <hash> comes
from the Job's rendered spec ("scope.dbMigrateJobSpec" in
templates/jobs/db-migrate.yaml). Kubernetes rejects in-place changes to a
Job's pod template, so any spec change (for example a new migration image)
renders a new Job, which Helm creates while deleting the previous one. An
unchanged spec keeps its name: retrying a timed-out install/upgrade reuses
and waits for the existing Job instead of starting a second, concurrent
migration run (migrations take no lock). Unlike a revision suffix, this also
works for `helm template`-based tools, which always render revision 1. The
release name is truncated (dropping any trailing "-" or ".") so
"-db-migrate-<hash>" fits the 63-character Job-name limit.
*/}}
{{- define "scope.dbMigrateJobName" -}}
{{- $hash := include "scope.dbMigrateJobSpec" . | sha256sum | trunc 10 -}}
{{- $release := regexReplaceAll "[-.]+$" (include "scope.fullname" . | trunc 41) "" -}}
{{- printf "%s-db-migrate-%s" $release $hash -}}
{{- end -}}

{{/*
The local Entra redirect-registration Job's name,
"<release>-entra-local-init-<hash>", derived from its rendered spec
("scope.entraInitJobSpec" in templates/jobs/entra-local-init.yaml) exactly
like "scope.dbMigrateJobName": a changed spec renders a new Job, an
unchanged one keeps the completed Job, and the release name is truncated so
the name fits 63 characters.
*/}}
{{- define "scope.entraInitJobName" -}}
{{- $hash := include "scope.entraInitJobSpec" . | sha256sum | trunc 10 -}}
{{- $release := regexReplaceAll "[-.]+$" (include "scope.fullname" . | trunc 35) "" -}}
{{- printf "%s-entra-local-init-%s" $release $hash -}}
{{- end -}}

{{/*
Name of the shared workload-identity ServiceAccount. Must match the Bicep
template's federated subject.
*/}}
{{- define "scope.serviceAccountName" -}}
{{- if .Values.local.enabled -}}
{{- include "scope.componentName" (dict "component" "local" "context" .) -}}
{{- else -}}
{{- .Values.azure.serviceAccountName -}}
{{- end -}}
{{- end -}}

{{/*
Name of the worker-scoped workload-identity ServiceAccount (ACP workers
only). Narrower identity than scope.serviceAccountName — see WORKERS.md
"Worker identity isolation".
*/}}
{{- define "scope.workerServiceAccountName" -}}
{{- if .Values.local.enabled -}}
{{- include "scope.componentName" (dict "component" "local-worker" "context" .) -}}
{{- else -}}
{{- .Values.azure.workerServiceAccountName -}}
{{- end -}}
{{- end -}}

{{/* Local emulator URLs must match the release-prefixed Services and vault seed. */}}
{{- define "scope.localVaultUrl" -}}
{{- printf "https://%s:8443" (include "scope.componentName" (dict "component" "lowkey-vault" "context" .)) -}}
{{- end -}}

{{/*
Azurite's well-known development account (a public, emulator-only key) at the
release-prefixed azurite Service — never a real storage account.
*/}}
{{- define "scope.localStorageConnectionString" -}}
{{- $host := include "scope.componentName" (dict "component" "azurite" "context" .) -}}
{{- printf "DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;QueueEndpoint=http://%s:10001/devstoreaccount1;BlobEndpoint=http://%s:10000/devstoreaccount1;" $host $host -}}
{{- end -}}
