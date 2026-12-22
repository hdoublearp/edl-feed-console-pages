#!/usr/bin/env bash
# EDL Feed Console (GitHub Pages): interactive deployment.
#
#   ./deploy.sh              ask for the names, show the plan, deploy
#   ./deploy.sh --dry-run    ask for the names and print every command without running any
#   ./deploy.sh --update     no questions: apply the answers saved by the last run (.deploy.env,
#                            or EDL_* environment variables) on top of what is already deployed
#   ./deploy.sh --yes        do not stop for the final confirmation
#
# Azure side: the resource group, the feed storage account with its two containers and the
# empty feed blobs, optionally a network security perimeter around it, the managed identity
# the workflows sign in as, its GitHub federated credential and its role assignments.
# GitHub side: the edl-feeds environment, the repository variables the workflows read, and
# GitHub Pages from /docs.
#
# Safe to run again, and safe on top of a setup made by hand: whatever exists is found and
# reused. A storage account, container, blob, perimeter, environment or Pages site that is
# already there is never reconfigured, emptied or replaced; only missing pieces are added and
# the repository variables are brought in line with your answers. Answers are kept in
# .deploy.env (names and choices only, no secrets).
#
# Needs: Azure CLI signed in (az login) with rights to create resources and role assignments,
# and GitHub CLI signed in (gh auth login) with admin access to your copy of this repository.

set -euo pipefail
cd "$(dirname "$0")"

DRY_RUN=0
ASSUME_YES=0
NO_PROMPT=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --yes|-y) ASSUME_YES=1 ;;
    --update) NO_PROMPT=1; ASSUME_YES=1 ;;
    -h|--help) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

ANSWERS=.deploy.env
ANSWER_VARS="EDL_REPO EDL_BRANCH EDL_SUBSCRIPTION EDL_LOCATION EDL_RESOURCE_GROUP EDL_IDENTITY
  EDL_CREATE_STORAGE EDL_STORAGE_ACCOUNT EDL_STORAGE_RESOURCE_GROUP EDL_FEED_CONTAINER EDL_LEDGER_CONTAINER
  EDL_ANONYMOUS_READ EDL_NETWORK EDL_CREATE_PERIMETER EDL_PERIMETER_NAME EDL_PERIMETER_PROFILE
  EDL_PERIMETER_RESOURCE_GROUP EDL_FEED_READER_CIDRS EDL_RUNNER_LABELS EDL_ACCEPT_PUBLIC_FEEDS EDL_SEED_BLOBS EDL_ENABLE_PAGES"
# Saved answers are the defaults; a value given in the environment wins over a saved one.
if [ -f "$ANSWERS" ]; then
  for v in $ANSWER_VARS; do
    if [ -n "${!v+x}" ]; then printf -v "GIVEN_$v" '%s' "${!v}"; fi
  done
  # shellcheck disable=SC1090
  . "./$ANSWERS"
  for v in $ANSWER_VARS; do
    k="GIVEN_$v"
    if [ -n "${!k+x}" ]; then printf -v "$v" '%s' "${!k}"; fi
  done
fi

bold() { printf '\n\033[1m%s\033[0m\n' "$*"; }
note() { printf '  %s\n' "$*"; }
die() { printf '\nError: %s\n' "$*" >&2; exit 1; }

# run CMD...: print the command; execute it unless this is a dry run.
run() {
  printf '  $'; printf ' %q' "$@"; printf '\n'
  [ "$DRY_RUN" = 1 ] || "$@"
}

# ask VAR "Question" "default" [validator]: keeps a value already set (environment or .deploy.env)
# as the default. With --update nothing is asked: the default is the answer.
ask() {
  local var=$1 question=$2 default=${3-} check=${4-} current answer
  current=${!var-}
  [ -n "$current" ] && default=$current
  if [ "$NO_PROMPT" = 1 ]; then
    if [ -n "$check" ] && ! "$check" "$default"; then die "$var is missing or not usable ('$default'). Run ./deploy.sh without --update, or set $var."; fi
    printf -v "$var" '%s' "$default"
    note "$question: ${default:-(empty)}"
    return
  fi
  while true; do
    if [ -n "$default" ]; then printf '%s [%s]: ' "$question" "$default"; else printf '%s: ' "$question"; fi
    IFS= read -r answer || die "No input. Run this in a terminal, or set $var in the environment."
    answer=${answer:-$default}
    answer=$(printf '%s' "$answer" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
    if [ -n "$check" ] && ! "$check" "$answer"; then continue; fi
    printf -v "$var" '%s' "$answer"
    return
  done
}

# ask_yes VAR "Question" default(y|n): stores y or n.
ask_yes() {
  local var=$1 question=$2 default=$3 current answer hint
  current=${!var-}
  [ -n "$current" ] && default=$current
  if [ "$NO_PROMPT" = 1 ]; then
    printf -v "$var" '%s' "$default"
    note "$question: $default"
    return
  fi
  [ "$default" = y ] && hint='Y/n' || hint='y/N'
  while true; do
    printf '%s [%s]: ' "$question" "$hint"
    IFS= read -r answer || die "No input. Run this in a terminal, or set $var in the environment."
    case "$(printf '%s' "${answer:-$default}" | tr 'A-Z' 'a-z')" in
      y|yes) printf -v "$var" y; return ;;
      n|no) printf -v "$var" n; return ;;
      *) note "Answer y or n." ;;
    esac
  done
}

# ---- validators (print why and return 1 to ask again)
need() { [ -n "$1" ] || { note "A value is required."; return 1; }; }
rg_name() { [[ $1 =~ ^[A-Za-z0-9._()-]{1,90}$ && $1 != *. ]] || { note "1 to 90 letters, digits, dots, dashes, underscores or brackets; not ending in a dot."; return 1; }; }
repo_name() { [[ $1 =~ ^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9._-]+$ ]] || { note "Write it as OWNER/REPOSITORY, for example YOUR-ORG/edl-console."; return 1; }; }
branch_name() { [[ $1 =~ ^[A-Za-z0-9._/-]+$ ]] || { note "A branch name such as main."; return 1; }; }
ident_name() { [[ $1 =~ ^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$ ]] || { note "3 to 128 letters, digits, dashes or underscores."; return 1; }; }
storage_name() { [[ $1 =~ ^[a-z0-9]{3,24}$ ]] || { note "3 to 24 lower-case letters and digits, nothing else."; return 1; }; }
container_name() { [[ $1 =~ ^[a-z0-9]([a-z0-9-]{1,61}[a-z0-9])$ && $1 != *--* ]] || { note "3 to 63 lower-case letters, digits or single dashes."; return 1; }; }
nsp_name() { [[ $1 =~ ^[A-Za-z0-9]([A-Za-z0-9_.-]{0,78}[A-Za-z0-9_])?$ ]] || { note "Letters, digits, dots, dashes or underscores, up to 80."; return 1; }; }
network_choice() { case "$1" in a|b|c) ;; *) note "Answer a, b or c."; return 1 ;; esac; }
labels_json() { [[ $1 =~ ^\[\"[A-Za-z0-9._-]+\"(,\ ?\"[A-Za-z0-9._-]+\")*\]$ ]] || { note "A JSON list of runner labels, for example [\"self-hosted\",\"edl\"]."; return 1; }; }
cidr_list() {
  local item
  [ -n "$1" ] || { note "At least one range is required."; return 1; }
  for item in ${1//,/ }; do
    [[ $item =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}(/([0-9]|[12][0-9]|3[0-2]))?$ ]] || { note "'$item' is not an IPv4 address or CIDR range such as 198.51.100.0/24."; return 1; }
  done
}

# "a, b c" -> ["a","b"] ; bare addresses become /32
json_list() {
  local out="" item
  for item in ${1//,/ }; do
    [[ $item == */* ]] || item="$item/32"
    out="$out${out:+,}\"$item\""
  done
  printf '[%s]' "$out"
}

command -v az >/dev/null || die "The Azure CLI (az) is not installed. See https://learn.microsoft.com/cli/azure/install-azure-cli"
command -v gh >/dev/null || die "The GitHub CLI (gh) is not installed. See https://cli.github.com"
[ -f infra/main.bicep ] && [ -f docs/policy.json ] || die "Run this from the repository (infra/main.bicep and docs/ are expected next to it)."
if [ "$NO_PROMPT" = 1 ] && [ ! -f "$ANSWERS" ] && [ -z "${EDL_STORAGE_ACCOUNT-}" ]; then
  die "--update applies saved answers, and there is no $ANSWERS yet. Run ./deploy.sh once without --update."
fi

# ------------------------------------------------------------------ questions

bold "EDL Feed Console: deployment for the GitHub Pages edition"
[ "$DRY_RUN" = 1 ] && note "Dry run: commands are printed, nothing is looked up, created or changed. It shows what a first deployment would run."
[ "$NO_PROMPT" = 1 ] && note "Update: using the saved answers." || note "Press Enter to accept the value in [brackets]."

if [ "$DRY_RUN" = 1 ]; then
  CURRENT_SUB=${EDL_SUBSCRIPTION:-00000000-0000-0000-0000-000000000000}
  CURRENT_REPO=${EDL_REPO:-YOUR-ORG/edl-console}
else
  CURRENT_SUB=$(az account show --query id -o tsv 2>/dev/null) || die "Not signed in to Azure. Run: az login"
  gh auth status >/dev/null 2>&1 || die "Not signed in to GitHub. Run: gh auth login"
  CURRENT_REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null || true)
fi

bold "GitHub"
ask EDL_REPO "Your copy of this repository (OWNER/REPOSITORY)" "$CURRENT_REPO" repo_name
if [ "$DRY_RUN" = 1 ]; then
  REPO_BRANCH=main
else
  REPO_BRANCH=$(gh api "repos/$EDL_REPO" -q .default_branch 2>/dev/null) || die "Cannot read $EDL_REPO with the signed-in GitHub account."
fi
ask EDL_BRANCH "Default branch (the page is published from its /docs folder)" "$REPO_BRANCH" branch_name

bold "Azure"
ask EDL_SUBSCRIPTION "Subscription ID" "$CURRENT_SUB" need
ask EDL_LOCATION "Azure region for anything this creates" "eastus" need
ask EDL_RESOURCE_GROUP "Resource group name (created if missing)" "edl-console-rg" rg_name
ask EDL_IDENTITY "Name of the managed identity the workflows sign in as" "edl-console-identity" ident_name

bold "Feed storage"
ask_yes EDL_CREATE_STORAGE "Create the feed storage account (n = use one that already exists)" y
if [ "$EDL_CREATE_STORAGE" = y ]; then
  ask EDL_STORAGE_ACCOUNT "Storage account name (must be unique in Azure)" "edlfeeds$(printf '%05d' $((RANDOM % 100000)))" storage_name
  EDL_STORAGE_RESOURCE_GROUP=$EDL_RESOURCE_GROUP
else
  ask EDL_STORAGE_ACCOUNT "Existing storage account name" "" storage_name
  ask EDL_STORAGE_RESOURCE_GROUP "Resource group of the existing storage account" "$EDL_RESOURCE_GROUP" rg_name
  note "An existing account is used as it is: none of its settings are changed."
fi
ask EDL_FEED_CONTAINER "Container for the feeds the firewall reads (created if missing)" "ioc" container_name
ask EDL_LEDGER_CONTAINER "Private container for the ledger (created if missing)" "edl-ledger" container_name
[ "$EDL_FEED_CONTAINER" != "$EDL_LEDGER_CONTAINER" ] || die "The feeds and the ledger need two different containers: the ledger holds names and reasons."
if [ "$EDL_CREATE_STORAGE" = y ]; then
  note "A firewall cannot sign in to Azure, so it reads the feed blobs by URL without credentials."
  note "With a perimeter (next) only the ranges you list can reach them."
  ask_yes EDL_ANONYMOUS_READ "Allow reading the feed container without credentials" y
else
  EDL_ANONYMOUS_READ=n
fi

bold "Network path from the workflow to storage"
note "a  The account is in a network security perimeter: each run admits its own address for the"
note "   length of the job, on GitHub-hosted runners."
note "b  The account accepts connections from any network."
note "c  The account is restricted some other way: the workflows run on your own runner inside it."
ask EDL_NETWORK "Which applies (a, b or c)" a network_choice
EDL_CREATE_PERIMETER=${EDL_CREATE_PERIMETER-}
EDL_RUNNER_LABELS=${EDL_RUNNER_LABELS-}
if [ "$EDL_NETWORK" = a ]; then
  if [ "$EDL_CREATE_STORAGE" = y ]; then
    ask_yes EDL_CREATE_PERIMETER "Create the perimeter and put the new storage account in it (n = the perimeter exists)" y
  else
    note "Putting an existing account into a new perimeter changes who can reach it. Answer n if"
    note "it is in a perimeter already; this script then only adds the identity's permission on it."
    ask_yes EDL_CREATE_PERIMETER "Create a perimeter and put the existing storage account in it" n
  fi
  ask EDL_PERIMETER_NAME "Perimeter name" "edl-console-nsp" nsp_name
  ask EDL_PERIMETER_PROFILE "Perimeter profile name" "edl-console-nsp-profile" nsp_name
  if [ "$EDL_CREATE_PERIMETER" = y ]; then
    EDL_PERIMETER_RESOURCE_GROUP=$EDL_RESOURCE_GROUP
    note "Who may reach the storage account: the firewall that fetches the feeds, and the network"
    note "you are on now if you want this script to upload the empty feed blobs."
    ask EDL_FEED_READER_CIDRS "Storage source ranges, separated by commas" "" cidr_list
  else
    ask EDL_PERIMETER_RESOURCE_GROUP "Resource group of the existing perimeter" "$EDL_RESOURCE_GROUP" rg_name
    EDL_FEED_READER_CIDRS=${EDL_FEED_READER_CIDRS-}
  fi
else
  EDL_CREATE_PERIMETER=n
  EDL_PERIMETER_NAME=${EDL_PERIMETER_NAME-}; EDL_PERIMETER_PROFILE=${EDL_PERIMETER_PROFILE-}
  EDL_PERIMETER_RESOURCE_GROUP=${EDL_PERIMETER_RESOURCE_GROUP-}; EDL_FEED_READER_CIDRS=${EDL_FEED_READER_CIDRS-}
  if [ "$EDL_NETWORK" = c ]; then
    ask EDL_RUNNER_LABELS "Labels of your runner, as a JSON list" '["self-hosted","edl"]' labels_json
  else
    EDL_RUNNER_LABELS='["ubuntu-latest"]'
  fi
  if [ "$EDL_CREATE_STORAGE" = y ] && [ "$EDL_ANONYMOUS_READ" = y ] && [ "$EDL_NETWORK" = b ]; then
    note "WARNING: without a perimeter, anyone on the internet who knows the URL can read the feeds,"
    note "including the Isolation lists, which name your own hosts."
    ask_yes EDL_ACCEPT_PUBLIC_FEEDS "Continue with publicly readable feeds" n
    [ "$EDL_ACCEPT_PUBLIC_FEEDS" = y ] || die "Stopped. Run again and choose a perimeter, or answer n to reading without credentials."
  fi
fi

bold "Optional"
ask_yes EDL_SEED_BLOBS "Upload the empty feed blobs from here if they are missing (the workflow creates them otherwise)" y
ask_yes EDL_ENABLE_PAGES "Turn on GitHub Pages from /docs if it is not on yet" y

# Remember the answers for the next run. Names and choices only; nothing secret.
if [ "$DRY_RUN" != 1 ]; then
  {
    echo "# Answers from the last ./deploy.sh run. Names and choices only; safe to delete."
    for v in $ANSWER_VARS; do
      printf '%s=%q\n' "$v" "${!v-}"
    done
  } > "$ANSWERS"
fi

SUB=$EDL_SUBSCRIPTION
RG=$EDL_RESOURCE_GROUP
REPO=$EDL_REPO
BRANCH=$EDL_BRANCH
IDENT=$EDL_IDENTITY
STORAGE=$EDL_STORAGE_ACCOUNT
STORAGE_RG=$EDL_STORAGE_RESOURCE_GROUP
STORAGE_ID="/subscriptions/$SUB/resourceGroups/$STORAGE_RG/providers/Microsoft.Storage/storageAccounts/$STORAGE"
ENVIRONMENT=edl-feeds
NSP_API=2024-07-01
NSP_ROLE="EDL perimeter access-rule operator"
if [ "$EDL_NETWORK" = a ]; then
  NSP_RG=$EDL_PERIMETER_RESOURCE_GROUP
  NSP_ID="/subscriptions/$SUB/resourceGroups/$NSP_RG/providers/Microsoft.Network/networkSecurityPerimeters/$EDL_PERIMETER_NAME"
  PROFILE_ID="$NSP_ID/profiles/$EDL_PERIMETER_PROFILE"
fi

bold "Plan"
note "Repository          $REPO (branch $BRANCH, environment $ENVIRONMENT)"
note "Subscription        $SUB"
note "Resource group      $RG ($EDL_LOCATION)"
note "Workflow identity   $IDENT, trusted for repo:$REPO:environment:$ENVIRONMENT"
note "Feed storage        $STORAGE in $STORAGE_RG ($([ "$EDL_CREATE_STORAGE" = y ] && echo 'created if missing' || echo 'existing, settings untouched'))"
note "Containers          $EDL_FEED_CONTAINER (feeds) and $EDL_LEDGER_CONTAINER (ledger), created if missing"
case "$EDL_NETWORK" in
  a) note "Network path        perimeter $EDL_PERIMETER_NAME / $EDL_PERIMETER_PROFILE ($([ "$EDL_CREATE_PERIMETER" = y ] && echo "created or updated; storage open to $EDL_FEED_READER_CIDRS" || echo "existing, in $NSP_RG"))" ;;
  b) note "Network path        the account accepts any network; GitHub-hosted runners" ;;
  c) note "Network path        your own runner: $EDL_RUNNER_LABELS" ;;
esac
note "Empty feed blobs    $([ "$EDL_SEED_BLOBS" = y ] && echo 'uploaded from here if missing; existing blobs are never touched' || echo 'left to the workflow')"
note "GitHub Pages        $([ "$EDL_ENABLE_PAGES" = y ] && echo 'turned on from /docs if it is not on yet' || echo 'left as it is')"

if [ "$ASSUME_YES" != 1 ] && [ "$DRY_RUN" != 1 ]; then
  GO=""
  ask_yes GO "Go ahead" n
  [ "$GO" = y ] || { note "Nothing was changed. Your answers are saved in $ANSWERS."; exit 0; }
fi

# ------------------------------------------------------------------ helpers for what exists

# In a dry run nothing is looked up, so everything counts as missing and every command is shown.
arm_exists() { [ "$DRY_RUN" != 1 ] && az rest --method get --url "https://management.azure.com$1?api-version=$2" --output none 2>/dev/null; }

# grant PRINCIPAL ROLE SCOPE: adds the role assignment unless the identity already has it there.
grant() {
  local have=0
  if [ "$DRY_RUN" != 1 ]; then
    have=$(az role assignment list --assignee "$1" --role "$2" --scope "$3" --query "[?scope=='$3'] | length(@)" -o tsv 2>/dev/null || echo 0)
  fi
  if [ "${have:-0}" != 0 ]; then
    note "Already assigned: $2 on ${3##*/}."
  else
    run az role assignment create --assignee-object-id "$1" --assignee-principal-type ServicePrincipal --role "$2" --scope "$3" --output none
  fi
}

# setvar NAME VALUE: sets a repository variable unless it already has that value.
setvar() {
  local now=""
  [ "$DRY_RUN" = 1 ] || now=$(gh api "repos/$REPO/actions/variables/$1" -q .value 2>/dev/null || true)
  if [ "$now" = "$2" ]; then note "$1 is already $2"; else run gh variable set "$1" -R "$REPO" -b "$2"; fi
}

# dropvar NAME: removes a repository variable that would contradict the chosen network path.
dropvar() {
  [ "$DRY_RUN" = 1 ] && return 0
  if gh api "repos/$REPO/actions/variables/$1" >/dev/null 2>&1; then run gh variable delete "$1" -R "$REPO"; fi
}

# ------------------------------------------------------------------ deployment

bold "1/7 Subscription and resource group"
run az account set --subscription "$SUB"
if [ "$DRY_RUN" != 1 ] && [ "$(az group exists --name "$RG")" = true ]; then
  note "Resource group $RG exists."
else
  run az group create --name "$RG" --location "$EDL_LOCATION" --output none
fi

bold "2/7 Feed storage and perimeter"
STORAGE_EXISTS=0
arm_exists "$STORAGE_ID" 2023-05-01 && STORAGE_EXISTS=1
# A dry run looks nothing up: an account you said exists is taken to exist.
if [ "$DRY_RUN" = 1 ] && [ "$EDL_CREATE_STORAGE" != y ]; then STORAGE_EXISTS=1; fi
CREATE_STORAGE=false
if [ "$STORAGE_EXISTS" = 1 ]; then
  note "Storage account $STORAGE exists; it is used as it is and none of its settings are changed."
elif [ "$EDL_CREATE_STORAGE" = y ]; then
  CREATE_STORAGE=true
  if [ "$DRY_RUN" != 1 ]; then
    [ "$(az storage account check-name --name "$STORAGE" --query nameAvailable -o tsv)" = true ] \
      || die "The storage account name $STORAGE is taken by someone else. Run again and choose another."
  fi
else
  die "Storage account $STORAGE was not found in resource group $STORAGE_RG."
fi
CREATE_PERIMETER=false
if [ "$EDL_NETWORK" = a ]; then
  if [ "$EDL_CREATE_PERIMETER" = y ]; then
    CREATE_PERIMETER=true
    arm_exists "$NSP_ID" "$NSP_API" && note "Perimeter $EDL_PERIMETER_NAME exists; its profile, the feed readers' rule and the storage association are brought in line."
  else
    arm_exists "$PROFILE_ID" "$NSP_API" || [ "$DRY_RUN" = 1 ] || die "Perimeter profile $EDL_PERIMETER_NAME/$EDL_PERIMETER_PROFILE was not found in resource group $NSP_RG."
    note "Perimeter $EDL_PERIMETER_NAME is used as it is."
  fi
fi
[ "$EDL_ANONYMOUS_READ" = y ] && ANONYMOUS=true || ANONYMOUS=false
if [ "$CREATE_STORAGE" = true ] || [ "$CREATE_PERIMETER" = true ]; then
  # Written to a parameters file so lists reach the template exactly as given.
  PARAMS_FILE=.deploy.parameters.json
  PARAMS=$(cat <<EOF
{
  "\$schema": "https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#",
  "contentVersion": "1.0.0.0",
  "parameters": {
    "location": { "value": "$EDL_LOCATION" },
    "storageAccount": { "value": "$STORAGE" },
    "storageResourceGroup": { "value": "$STORAGE_RG" },
    "feedContainer": { "value": "$EDL_FEED_CONTAINER" },
    "ledgerContainer": { "value": "$EDL_LEDGER_CONTAINER" },
    "createStorage": { "value": $CREATE_STORAGE },
    "anonymousFeedRead": { "value": $ANONYMOUS },
    "createPerimeter": { "value": $CREATE_PERIMETER },
    "perimeterName": { "value": "${EDL_PERIMETER_NAME:-edl-console-nsp}" },
    "perimeterProfile": { "value": "${EDL_PERIMETER_PROFILE:-edl-console-nsp-profile}" },
    "feedReaderCidrs": { "value": $(json_list "$EDL_FEED_READER_CIDRS") }
  }
}
EOF
)
  if [ "$DRY_RUN" = 1 ]; then
    note "(would write $PARAMS_FILE: createStorage=$CREATE_STORAGE, createPerimeter=$CREATE_PERIMETER, feedReaderCidrs=$(json_list "$EDL_FEED_READER_CIDRS"))"
  else
    printf '%s\n' "$PARAMS" > "$PARAMS_FILE"
    note "Parameters written to $PARAMS_FILE."
  fi
  run az deployment group create --resource-group "$RG" --name edl-console-pages --template-file infra/main.bicep \
    --parameters "@$PARAMS_FILE" --output none
else
  note "Nothing to create here."
fi

bold "3/7 Containers"
# Through Azure Resource Manager, so this works from any network. An existing container is
# left exactly as it is, including whether it can be read without credentials.
make_container() {
  local name=$1 access=$2
  if arm_exists "$STORAGE_ID/blobServices/default/containers/$name" 2023-05-01; then
    note "Container $name exists."
  elif [ "$access" = blob ]; then
    run az storage container-rm create --storage-account "$STORAGE_ID" --name "$name" --public-access blob --output none
  else
    run az storage container-rm create --storage-account "$STORAGE_ID" --name "$name" --output none
  fi
}
if [ "$CREATE_STORAGE" = true ]; then
  note "Created with the storage account: $EDL_FEED_CONTAINER and $EDL_LEDGER_CONTAINER."
else
  make_container "$EDL_FEED_CONTAINER" off
  make_container "$EDL_LEDGER_CONTAINER" off
fi

bold "4/7 Workflow identity"
if [ "$DRY_RUN" = 1 ]; then
  run az identity create -g "$RG" -n "$IDENT" --location "$EDL_LOCATION" --output none
  CLIENT_ID="<client id>"; PRINCIPAL_ID="<principal id>"; TENANT_ID="<tenant id>"
else
  if az identity show -g "$RG" -n "$IDENT" --output none 2>/dev/null; then
    note "Identity $IDENT exists."
  else
    run az identity create -g "$RG" -n "$IDENT" --location "$EDL_LOCATION" --output none
  fi
  CLIENT_ID=$(az identity show -g "$RG" -n "$IDENT" --query clientId -o tsv)
  PRINCIPAL_ID=$(az identity show -g "$RG" -n "$IDENT" --query principalId -o tsv)
  TENANT_ID=$(az account show --query tenantId -o tsv)
fi
# Trust runs of this repository's edl-feeds environment, and nothing else. A credential for that
# environment that is already there is kept, whatever its exact subject: some organizations
# need the ID-stamped form (see the README).
SUBJECT="repo:$REPO:environment:$ENVIRONMENT"
TRUSTED=""
[ "$DRY_RUN" = 1 ] || TRUSTED=$(az identity federated-credential list -g "$RG" --identity-name "$IDENT" \
  --query "[?issuer=='https://token.actions.githubusercontent.com' && ends_with(subject, ':environment:$ENVIRONMENT')].subject | [0]" -o tsv 2>/dev/null || true)
if [ -n "$TRUSTED" ]; then
  note "Federated credential exists for $TRUSTED."
  [ "$TRUSTED" = "$SUBJECT" ] || note "It names a different subject than $SUBJECT. It is left alone; remove it yourself if the repository moved."
else
  run az identity federated-credential create -g "$RG" --identity-name "$IDENT" --name github-edl-feeds \
    --issuer https://token.actions.githubusercontent.com --subject "$SUBJECT" --audiences api://AzureADTokenExchange --output none
fi

bold "5/7 What the identity may do"
grant "$PRINCIPAL_ID" "Storage Blob Data Contributor" "$STORAGE_ID/blobServices/default/containers/$EDL_FEED_CONTAINER"
grant "$PRINCIPAL_ID" "Storage Blob Data Contributor" "$STORAGE_ID/blobServices/default/containers/$EDL_LEDGER_CONTAINER"
if [ "$EDL_NETWORK" = a ]; then
  # Each run adds and removes an inbound rule for its own address on this one profile.
  ROLE_SCOPE="/subscriptions/$SUB/resourceGroups/$NSP_RG"
  ROLE_SCOPES=""
  [ "$DRY_RUN" = 1 ] || ROLE_SCOPES=$(az role definition list --name "$NSP_ROLE" --query "[0].assignableScopes | join(' ', @)" -o tsv 2>/dev/null || true)
  if [ -n "$ROLE_SCOPES" ]; then
    note "Role '$NSP_ROLE' exists."
    case " $ROLE_SCOPES " in
      *" $ROLE_SCOPE "*|*" /subscriptions/$SUB "*|*" / "*) ;;
      *) note "It cannot be assigned in $NSP_RG yet (its assignable scopes: $ROLE_SCOPES)."
         note "Add $ROLE_SCOPE to the role's assignable scopes, then run ./deploy.sh --update." ;;
    esac
  else
    ROLE_FILE=.deploy.nsp-role.json
    ROLE_JSON="{\"Name\":\"$NSP_ROLE\",\"Description\":\"Read, add and remove access rules on a network security perimeter profile.\",\"Actions\":[\"Microsoft.Network/networkSecurityPerimeters/profiles/accessRules/read\",\"Microsoft.Network/networkSecurityPerimeters/profiles/accessRules/write\",\"Microsoft.Network/networkSecurityPerimeters/profiles/accessRules/delete\"],\"AssignableScopes\":[\"$ROLE_SCOPE\"]}"
    if [ "$DRY_RUN" = 1 ]; then note "(would write $ROLE_FILE: $ROLE_JSON)"; else printf '%s\n' "$ROLE_JSON" > "$ROLE_FILE"; fi
    run az role definition create --role-definition "@$ROLE_FILE" --output none
  fi
  # A new role definition can take a few minutes to become assignable.
  tries=0
  until grant "$PRINCIPAL_ID" "$NSP_ROLE" "$PROFILE_ID"; do
    tries=$((tries + 1))
    if [ "$tries" -ge 10 ]; then
      note "Could not assign '$NSP_ROLE' on the perimeter profile. Run ./deploy.sh --update in a few minutes."
      break
    fi
    note "Waiting for the role to become assignable ($tries/10)..."
    sleep 30
  done
fi

bold "6/7 Empty feed blobs"
# The workflow creates a missing feed blob itself, so this is a convenience: the feed URLs
# answer before the first request. A blob that exists is never uploaded over.
# Shared keys may be off, so this signs in as you: you get write access to the feed container
# for as long as it takes and lose it again afterwards.
seed_blobs() {
  local me scope blob tries ok had
  me=$(az ad signed-in-user show --query id -o tsv) || return 1
  scope="$STORAGE_ID/blobServices/default/containers/$EDL_FEED_CONTAINER"
  # If you already hold the role at this scope it is left alone afterwards.
  had=$(az role assignment list --assignee "$me" --role "Storage Blob Data Contributor" --scope "$scope" --query "[?scope=='$scope'] | length(@)" -o tsv 2>/dev/null || echo 0)
  [ "$had" != 0 ] || az role assignment create --assignee-object-id "$me" --assignee-principal-type User \
    --role "Storage Blob Data Contributor" --scope "$scope" --output none || return 1
  : > .empty-feed.txt
  ok=1
  for blob in temporary.txt permanent.txt; do
    tries=0
    until [ "$(az storage blob exists --account-name "$STORAGE" -c "$EDL_FEED_CONTAINER" -n "$blob" --auth-mode login --query exists -o tsv 2>/dev/null)" = true ] \
       || az storage blob upload --account-name "$STORAGE" -c "$EDL_FEED_CONTAINER" -n "$blob" -f .empty-feed.txt \
            --content-type "text/plain; charset=utf-8" --auth-mode login --overwrite false --output none 2>/dev/null; do
      tries=$((tries + 1))
      if [ "$tries" -ge 8 ]; then ok=0; break; fi
      note "Waiting for storage to accept $blob ($tries/8)..."
      sleep 15
    done
    [ "$ok" = 1 ] && note "$blob is in place." || break
  done
  rm -f .empty-feed.txt
  [ "$had" != 0 ] || az role assignment delete --assignee "$me" --role "Storage Blob Data Contributor" --scope "$scope" --output none 2>/dev/null || true
  [ "$ok" = 1 ]
}
if [ "$EDL_SEED_BLOBS" != y ]; then
  note "Skipped. The workflow creates each feed blob the first time it runs."
elif [ "$DRY_RUN" = 1 ]; then
  note "(would upload empty temporary.txt and permanent.txt to $STORAGE/$EDL_FEED_CONTAINER, only where they are missing)"
elif ! seed_blobs; then
  note "Could not upload from here: most likely this machine's address is not admitted to the storage"
  note "account, or the role assignment has not taken effect yet. Nothing to fix: the workflow creates"
  note "each missing feed blob the first time it runs."
fi

bold "7/7 Repository $REPO"
if [ "$DRY_RUN" != 1 ]; then
  [ "$(gh api "repos/$REPO" -q .has_issues)" = true ] || run gh repo edit "$REPO" --enable-issues
  [ "$(gh api "repos/$REPO/actions/permissions" -q .enabled 2>/dev/null || echo true)" = true ] \
    || note "GitHub Actions is switched off for this repository. Turn it on under Settings, Actions, General."
fi
# The environment the federated credential names. A new one is limited to the default branch, so
# only workflow code on that branch can sign in to Azure. An existing one keeps its settings.
if [ "$DRY_RUN" != 1 ] && gh api "repos/$REPO/environments/$ENVIRONMENT" >/dev/null 2>&1; then
  note "Environment $ENVIRONMENT exists; its settings are left as they are."
else
  run gh api -X PUT "repos/$REPO/environments/$ENVIRONMENT" -F 'deployment_branch_policy[protected_branches]=false' \
    -F 'deployment_branch_policy[custom_branch_policies]=true' --silent
  run gh api -X POST "repos/$REPO/environments/$ENVIRONMENT/deployment-branch-policies" -f "name=$BRANCH" --silent
fi
setvar AZURE_CLIENT_ID "$CLIENT_ID"
setvar AZURE_TENANT_ID "$TENANT_ID"
setvar AZURE_STORAGE_ACCOUNT "$STORAGE"
setvar EDL_CONTAINER "$EDL_FEED_CONTAINER"
setvar EDL_LEDGER_CONTAINER "$EDL_LEDGER_CONTAINER"
setvar EDL_BLOB_TEMP temporary.txt
setvar EDL_BLOB_PERM permanent.txt
setvar EDL_BLOB_ISOLATION_INBOUND isolationinbound.txt
setvar EDL_BLOB_ISOLATION_OUTBOUND isolationoutbound.txt
setvar EDL_BLOB_PERIMETER perimeter.txt
setvar EDL_BLOB_ISOLATION_APPEXCEPTION appexception.txt
if [ "$EDL_NETWORK" = a ]; then
  if [ "$DRY_RUN" = 1 ]; then REGION=$EDL_LOCATION; else REGION=$(az storage account show --ids "$STORAGE_ID" --query location -o tsv); fi
  setvar EDL_NSP_PROFILE_ID "$PROFILE_ID"
  setvar EDL_STORAGE_REGION "$REGION"
else
  # A profile left over from an earlier choice would make every run look for a perimeter.
  dropvar EDL_NSP_PROFILE_ID
  dropvar EDL_STORAGE_REGION
  setvar EDL_RUNNER_LABELS "$EDL_RUNNER_LABELS"
fi

PAGES_URL=""
[ "$DRY_RUN" = 1 ] || PAGES_URL=$(gh api "repos/$REPO/pages" -q .html_url 2>/dev/null || true)
if [ -n "$PAGES_URL" ]; then
  note "GitHub Pages is on; its settings are left as they are."
elif [ "$EDL_ENABLE_PAGES" = y ]; then
  run gh api -X POST "repos/$REPO/pages" -f "source[branch]=$BRANCH" -f 'source[path]=/docs' --silent
  [ "$DRY_RUN" = 1 ] || PAGES_URL=$(gh api "repos/$REPO/pages" -q .html_url 2>/dev/null || true)
else
  note "GitHub Pages is not on. Turn it on from the /docs folder of $BRANCH under Settings, Pages."
fi
[ -n "$PAGES_URL" ] || PAGES_URL="https://$(printf '%s' "${REPO%%/*}" | tr 'A-Z' 'a-z').github.io/${REPO#*/}/"

# The policy editor saves through a pull request that a workflow merges. Rules on the default
# branch can stop that merge; this only looks, it changes no rule.
PROTECTED=""
if [ "$DRY_RUN" != 1 ]; then
  PROTECTED=$(gh api "repos/$REPO/rules/branches/$BRANCH" -q '[.[].type] | map(select(. == "pull_request" or . == "required_status_checks")) | unique | join(", ")' 2>/dev/null || true)
  if [ -z "$PROTECTED" ]; then
    CLASSIC=$(gh api "repos/$REPO/branches/$BRANCH/protection" -q 'if .required_pull_request_reviews or .required_status_checks then "yes" else "" end' 2>/dev/null || true)
    [ -z "$CLASSIC" ] || PROTECTED="required reviews or status checks"
  fi
fi

bold "Done"
[ "$DRY_RUN" = 1 ] && note "Dry run: nothing was created or changed."
note "Console:  $PAGES_URL"
note "Feed URLs for the firewall's External Dynamic Lists (type IP List):"
for blob in temporary.txt permanent.txt perimeter.txt isolationinbound.txt isolationoutbound.txt appexception.txt; do
  note "  https://$STORAGE.blob.core.windows.net/$EDL_FEED_CONTAINER/$blob"
done
note "Feeds imported with Feed aggregator, and ASN feeds (as<number>.txt), appear in the same container."

bold "Left for you"
if ! grep -q "\"repo\": *\"$REPO\"" docs/policy.json; then
  note "- Set \"repo\" to \"$REPO\" in docs/policy.json and commit it to $BRANCH, or the page looks for"
  note "  the wrong repository. While there, replace the placeholder organization ranges."
fi
note "- Settings, Pages: set the visibility to Private if your plan offers it."
note "- Give people who should use the console write access to $REPO. That is also who may save"
note "  a policy change; the workflow closes a pull request from anyone else."
if [ -n "$PROTECTED" ]; then
  note "- $BRANCH has rules ($PROTECTED) that can stop the policy workflow from merging a saved"
  note "  policy. See 'Branch protection and the policy editor' in EDL-SETUP.md."
fi
note "- Test: gh workflow run edl-prune.yml -R $REPO   then   gh run watch -R $REPO"
note "To change anything later, run ./deploy.sh again; to re-apply the same answers, ./deploy.sh --update."
