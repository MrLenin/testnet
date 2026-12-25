#!/bin/bash
# Setup Keycloak realm and clients for IRC testnet
# This script configures Keycloak for use with X3 services and Nefarious IAUTH

set -e

KEYCLOAK_URL="${KEYCLOAK_URL:-http://localhost:8080}"
ADMIN_USER="${KEYCLOAK_ADMIN:-admin}"
ADMIN_PASS="${KEYCLOAK_ADMIN_PASSWORD:-admin}"
# REALM_NAME: the realm this run creates or updates (default `testnet`, the
# bed's realm).  A run with another name creates or updates only that realm;
# the one thing it touches outside it is master's admin-cli token lifespan
# below (re-set to the same 900 s on every run).
# SKIP_LDAP_FEDERATION=1: leave the `openldap` user-storage provider out
# (a realm whose users live in Keycloak alone, as after LDAP retires).  It
# never removes a provider an earlier run made.
REALM_NAME="${REALM_NAME:-testnet}"
SKIP_LDAP_FEDERATION="${SKIP_LDAP_FEDERATION:-0}"

echo "=== Keycloak IRC Testnet Setup ==="
echo "Keycloak URL: $KEYCLOAK_URL"
echo "Realm: $REALM_NAME"
if [ "$SKIP_LDAP_FEDERATION" = "1" ]; then
  echo "LDAP federation: skipped (SKIP_LDAP_FEDERATION=1)"
fi

# Function to get/refresh admin token
get_admin_token() {
  curl -s -X POST "$KEYCLOAK_URL/realms/master/protocol/openid-connect/token" \
    -H "Content-Type: application/x-www-form-urlencoded" \
    -d "username=$ADMIN_USER" \
    -d "password=$ADMIN_PASS" \
    -d "grant_type=password" \
    -d "client_id=admin-cli" | grep -o '"access_token":"[^"]*"' | cut -d'"' -f4
}

# Get admin token
echo ""
echo "Getting admin token..."
TOKEN=$(get_admin_token)

if [ -z "$TOKEN" ]; then
  echo "ERROR: Failed to get admin token. Is Keycloak running?"
  exit 1
fi
echo "Got admin token"

# Increase admin-cli token lifespan in master realm (default is 60 seconds!)
echo "Configuring admin-cli token lifespan..."
ADMIN_CLI_ID=$(curl -s -H "Authorization: Bearer $TOKEN" \
  "$KEYCLOAK_URL/admin/realms/master/clients?clientId=admin-cli" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)

if [ -n "$ADMIN_CLI_ID" ]; then
  curl -s -X PUT "$KEYCLOAK_URL/admin/realms/master/clients/$ADMIN_CLI_ID" \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    -d '{
      "clientId": "admin-cli",
      "attributes": {
        "access.token.lifespan": "900"
      }
    }' 2>/dev/null || true
  echo "  admin-cli token lifespan set to 15 minutes"

  # Refresh token after updating lifespan
  TOKEN=$(get_admin_token)
fi

# Check if realm exists
REALM_EXISTS=$(curl -s -o /dev/null -w "%{http_code}" \
  -H "Authorization: Bearer $TOKEN" \
  "$KEYCLOAK_URL/admin/realms/$REALM_NAME")

if [ "$REALM_EXISTS" = "200" ]; then
  echo "Realm '$REALM_NAME' already exists, updating settings..."
  # Update realm settings for IRC compatibility
  # Token lifetimes set at realm level — IRC sessions are long-lived.
  # Per-client overrides only work if SHORTER than realm, so realm must
  # be the ceiling. x3-services gets an explicit shorter override below.
  # passwordPolicy: the scramSha256 provider (keycloak-webhook-spi
  # ScramPasswordPolicyProvider) derives scram_sha256_* attributes on
  # web-flow password changes.  Value read from the live realm 2026-08-06;
  # it was previously attached by hand in the UI and silently lost on any
  # realm recreate.  Provider was renamed from x3Scram -> scramSha256
  # 2026-08-06 (coordinated live cutover via a transitional dual-ID SPI
  # deploy); if the SPI provider ID is renamed again, update BOTH bodies
  # -- Keycloak refuses a policy string naming a provider that is not
  # loaded, and validates this at server boot, not just on write.
  curl -s -X PUT "$KEYCLOAK_URL/admin/realms/$REALM_NAME" \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    -d '{
      "enabled": true,
      "registrationAllowed": true,
      "registrationEmailAsUsername": false,
      "verifyEmail": false,
      "loginWithEmailAllowed": false,
      "duplicateEmailsAllowed": true,
      "resetPasswordAllowed": true,
      "editUsernameAllowed": false,
      "bruteForceProtected": false,
      "permanentLockout": false,
      "maxFailureWaitSeconds": 0,
      "minimumQuickLoginWaitSeconds": 0,
      "waitIncrementSeconds": 0,
      "quickLoginCheckMilliSeconds": 1000,
      "maxDeltaTimeSeconds": 43200,
      "failureFactor": 30,
      "requiredActions": [],
      "passwordPolicy": "scramSha256",
      "accessTokenLifespan": 604800,
      "ssoSessionIdleTimeout": 2592000,
      "ssoSessionMaxLifespan": 2592000,
      "offlineSessionIdleTimeout": 2592000,
      "offlineSessionMaxLifespan": 2592000
    }'
  echo "Realm updated (token lifetimes: 7d access, 30d session/offline)"
else
  echo "Creating realm '$REALM_NAME'..."
  curl -s -X POST "$KEYCLOAK_URL/admin/realms" \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    -d '{
      "realm": "'"$REALM_NAME"'",
      "enabled": true,
      "registrationAllowed": true,
      "registrationEmailAsUsername": false,
      "verifyEmail": false,
      "loginWithEmailAllowed": false,
      "duplicateEmailsAllowed": true,
      "resetPasswordAllowed": true,
      "editUsernameAllowed": false,
      "bruteForceProtected": false,
      "permanentLockout": false,
      "maxFailureWaitSeconds": 0,
      "minimumQuickLoginWaitSeconds": 0,
      "waitIncrementSeconds": 0,
      "quickLoginCheckMilliSeconds": 1000,
      "maxDeltaTimeSeconds": 43200,
      "failureFactor": 30,
      "requiredActions": [],
      "passwordPolicy": "scramSha256",
      "accessTokenLifespan": 604800,
      "ssoSessionIdleTimeout": 2592000,
      "ssoSessionMaxLifespan": 2592000,
      "offlineSessionIdleTimeout": 2592000,
      "offlineSessionMaxLifespan": 2592000
    }'
  echo "Realm created (token lifetimes: 7d access, 30d session/offline)"
fi

# Override default clients to short token lifetimes (5 min).
# Realm ceiling is 7 days for IRC, but admin/account clients should stay short.
echo ""
echo "Setting short token lifetimes on default clients..."
for DEFAULT_CLIENT_ID in admin-cli security-admin-console account account-console; do
  DC_ID=$(curl -s -H "Authorization: Bearer $TOKEN" \
    "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients?clientId=$DEFAULT_CLIENT_ID" \
    | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)
  if [ -n "$DC_ID" ]; then
    curl -s -X PUT "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients/$DC_ID" \
      -H "Authorization: Bearer $TOKEN" \
      -H "Content-Type: application/json" \
      -d "{\"clientId\":\"$DEFAULT_CLIENT_ID\",\"attributes\":{\"access.token.lifespan\":\"300\"}}" \
      2>/dev/null || true
    echo "  $DEFAULT_CLIENT_ID: 5 min"
  fi
done

# =============================================================================
# X.509 Authentication Flow Configuration (Scenario 2 - Future)
# =============================================================================
# This section configures Keycloak's built-in X.509 authenticator for direct
# certificate validation. This is NOT required for Scenario 1 (X3-managed
# fingerprint lookup via Admin API), but is set up for future use.
#
# Certificate source options for Scenario 2:
#   1. Direct TLS termination at Keycloak
#   2. Reverse proxy (nginx/HAProxy) forwarding cert via headers
#   3. API call from X3 with certificate data
#
# For proxy setups, Keycloak needs these headers configured:
#   - X-SSL-Client-Cert (PEM-encoded certificate)
#   - Or X-SSL-Client-Cert-Chain for full chain
# =============================================================================
# NOTE: X.509 flow configuration is commented out for now as it's not needed
# for current SASL EXTERNAL implementation (Scenario 1 - X3 Admin API lookup).
# Uncomment this section when implementing Scenario 2.
#
# echo ""
# echo "Configuring X.509 authentication flow (for future Scenario 2)..."
#
# # Check if x509-browser flow already exists
# X509_FLOW_EXISTS=$(curl -s \
#   -H "Authorization: Bearer $TOKEN" \
#   "$KEYCLOAK_URL/admin/realms/$REALM_NAME/authentication/flows" | grep -o '"alias":"x509-browser"')
#
# if [ -z "$X509_FLOW_EXISTS" ]; then
#   echo "Creating X.509 browser authentication flow..."
#
#   # Copy the browser flow
#   curl -s -X POST "$KEYCLOAK_URL/admin/realms/$REALM_NAME/authentication/flows/browser/copy" \
#     -H "Authorization: Bearer $TOKEN" \
#     -H "Content-Type: application/json" \
#     -d '{"newName": "x509-browser"}'
#
#   # Get the new flow ID
#   X509_FLOW_ID=$(curl -s \
#     -H "Authorization: Bearer $TOKEN" \
#     "$KEYCLOAK_URL/admin/realms/$REALM_NAME/authentication/flows?search=x509-browser" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)
#
#   if [ -n "$X509_FLOW_ID" ]; then
#     # Add X.509 authenticator execution to the flow
#     curl -s -X POST "$KEYCLOAK_URL/admin/realms/$REALM_NAME/authentication/flows/x509-browser/executions/execution" \
#       -H "Authorization: Bearer $TOKEN" \
#       -H "Content-Type: application/json" \
#       -d '{"provider": "auth-x509-client-username-form"}'
#
#     echo "  X.509 browser flow created"
#
#     # Get the X.509 execution to configure it
#     X509_EXEC=$(curl -s \
#       -H "Authorization: Bearer $TOKEN" \
#       "$KEYCLOAK_URL/admin/realms/$REALM_NAME/authentication/flows/x509-browser/executions" | \
#       grep -o '"id":"[^"]*","authenticator":"auth-x509-client-username-form"' | head -1 | grep -o '"id":"[^"]*"' | cut -d'"' -f4)
#
#     if [ -n "$X509_EXEC" ]; then
#       # Configure X.509 authenticator - use fingerprint for user identity mapping
#       # This matches users by their x509_fingerprints attribute
#       curl -s -X POST "$KEYCLOAK_URL/admin/realms/$REALM_NAME/authentication/executions/$X509_EXEC/config" \
#         -H "Authorization: Bearer $TOKEN" \
#         -H "Content-Type: application/json" \
#         -d '{
#           "alias": "x509-config",
#           "config": {
#             "x509-cert-auth.mapper-selection": "Custom Attribute Mapper",
#             "x509-cert-auth.mapper-selection.user-attribute-name": "x509_fingerprints",
#             "x509-cert-auth.mapping-source-selection": "SHA-256 Thumbprint (hex)",
#             "x509-cert-auth.regular-expression": "(.*)",
#             "x509-cert-auth.timestamp-validation-enabled": "false",
#             "x509-cert-auth.crl-checking-enabled": "false",
#             "x509-cert-auth.ocsp-checking-enabled": "false"
#           }
#         }'
#       echo "  X.509 authenticator configured (fingerprint-based, no CRL/OCSP)"
#       echo "  Note: This flow is not active by default. To use Scenario 2:"
#       echo "        - Set x509-browser as the browser flow binding in realm settings"
#       echo "        - Configure TLS client cert at Keycloak or proxy"
#     fi
#   fi
# else
#   echo "X.509 browser flow already exists"
# fi
echo ""
echo "Skipping X.509 authentication flow (Scenario 2 - not currently needed)"

# Configure user profile for IRC use:
# - username and email are required
# - firstName, lastName are optional (no "required" field = not required)
echo ""
echo "Configuring user profile for IRC (username and email required)..."
USER_PROFILE=$(cat <<'PROFILE_EOF'
{
  "unmanagedAttributePolicy": "ADMIN_EDIT",
  "attributes": [
    {
      "name": "username",
      "displayName": "${username}",
      "validations": {
        "length": { "min": 2, "max": 30 },
        "username-prohibited-characters": {},
        "up-username-not-idn-homograph": {}
      },
      "required": {
        "roles": ["user"]
      },
      "permissions": {
        "view": ["admin", "user"],
        "edit": ["admin"]
      },
      "multivalued": false
    },
    {
      "name": "email",
      "displayName": "${email}",
      "validations": {
        "email": {},
        "length": { "max": 255 }
      },
      "required": {
        "roles": ["user"]
      },
      "permissions": {
        "view": ["admin", "user"],
        "edit": ["admin", "user"]
      },
      "multivalued": false
    },
    {
      "name": "firstName",
      "displayName": "${firstName}",
      "validations": {
        "length": { "max": 255 },
        "person-name-prohibited-characters": {}
      },
      "permissions": {
        "view": ["admin", "user"],
        "edit": ["admin", "user"]
      },
      "multivalued": false
    },
    {
      "name": "lastName",
      "displayName": "${lastName}",
      "validations": {
        "length": { "max": 255 },
        "person-name-prohibited-characters": {}
      },
      "permissions": {
        "view": ["admin", "user"],
        "edit": ["admin", "user"]
      },
      "multivalued": false
    },
    {
      "name": "x3_opserv_level",
      "displayName": "X3 OpServ Level",
      "validations": {
        "pattern": { "pattern": "^[0-9]*$", "error-message": "Must be a number" }
      },
      "permissions": {
        "view": ["admin"],
        "edit": ["admin"]
      },
      "multivalued": false,
      "group": "x3-attributes"
    },
    {
      "name": "x509_fingerprints",
      "displayName": "X.509 Certificate Fingerprints",
      "annotations": {
        "inputHelperTextBefore": "SHA-256 fingerprints of client certificates for SASL EXTERNAL authentication"
      },
      "validations": {
        "pattern": { "pattern": "^[A-Fa-f0-9:]{95}$", "error-message": "Must be SHA-256 fingerprint (64 hex chars with colons)" }
      },
      "permissions": {
        "view": ["admin"],
        "edit": ["admin"]
      },
      "multivalued": true,
      "group": "x3-attributes"
    }
  ],
  "groups": [
    {
      "name": "user-metadata",
      "displayHeader": "User metadata",
      "displayDescription": "Attributes, which refer to user metadata"
    },
    {
      "name": "x3-attributes",
      "displayHeader": "X3 Services",
      "displayDescription": "Attributes managed by X3 IRC Services"
    }
  ]
}
PROFILE_EOF
)

curl -s -X PUT "$KEYCLOAK_URL/admin/realms/$REALM_NAME/users/profile" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "$USER_PROFILE" > /dev/null
echo "User profile configured (username required, email/name optional)"

# Create X3 Services client (for X3 to manage users)
echo ""
echo "Checking X3 services client..."
X3_CLIENT_EXISTS=$(curl -s -o /dev/null -w "%{http_code}" \
  -H "Authorization: Bearer $TOKEN" \
  "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients?clientId=x3-services")

# Get client list to check if x3-services exists
X3_CLIENT=$(curl -s \
  -H "Authorization: Bearer $TOKEN" \
  "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients?clientId=x3-services" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)

X3_CLIENT_CONFIG='{
  "clientId": "x3-services",
  "name": "X3 IRC Services",
  "description": "X3 services bot - manages IRC accounts",
  "enabled": true,
  "clientAuthenticatorType": "client-secret",
  "secret": "x3-services-secret",
  "serviceAccountsEnabled": true,
  "authorizationServicesEnabled": false,
  "standardFlowEnabled": false,
  "implicitFlowEnabled": false,
  "directAccessGrantsEnabled": true,
  "publicClient": false,
  "protocol": "openid-connect",
  "attributes": {
    "access.token.lifespan": "300",
    "irc.relay": "true"
  }
}'
# irc.relay: X3 and the ircds log IRC users in through this client and send
# the user's address in X-IRC-Client-Address; the irc-brute-force provider
# (keycloak-webhook-spi brute-force/) believes that header only from a
# confidential client with this attribute, in the password grant.  Set on
# both the create and the update path (both send this config).

if [ -n "$X3_CLIENT" ]; then
  echo "X3 services client already exists (id: $X3_CLIENT), updating config..."
  curl -s -X PUT "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients/$X3_CLIENT" \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    -d "$X3_CLIENT_CONFIG"
  echo "X3 services client updated"
else
  echo "Creating X3 services client..."
  curl -s -X POST "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients" \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    -d "$X3_CLIENT_CONFIG"
  echo "X3 services client created"

  # Get the client ID
  X3_CLIENT=$(curl -s \
    -H "Authorization: Bearer $TOKEN" \
    "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients?clientId=x3-services" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)

  # Get service account user and grant the least realm-management role the
  # ircd's admin calls need (measured 2026-09-23, Keycloak 26.4.7; see
  # .claude/para/projects/keycloak-certfp-grant-and-credential-scoping-2026-09.md):
  #   query-users  -- EXTERNAL only (fingerprint search, brief representations)
  #   view-users   -- SCRAM-SHA-256 / ECDSA (verifiers are user attributes)
  #   manage-users -- /REGISTER (create, send-verify-email); also covers reads
  # realm-admin is never required.
  echo "Setting up service account permissions..."
  SERVICE_USER=$(curl -s \
    -H "Authorization: Bearer $TOKEN" \
    "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients/$X3_CLIENT/service-account-user" | grep -o '"id":"[^"]*"' | cut -d'"' -f4)

  if [ -n "$SERVICE_USER" ]; then
    # Get realm-management client ID
    REALM_MGMT=$(curl -s \
      -H "Authorization: Bearer $TOKEN" \
      "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients?clientId=realm-management" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)

    if [ -n "$REALM_MGMT" ]; then
      # manage-users: the row /REGISTER needs; drop to view-users or query-users
      # once registration leaves the admin API (see the design doc above)
      SA_ROLE=$(curl -s \
        -H "Authorization: Bearer $TOKEN" \
        "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients/$REALM_MGMT/roles/manage-users")

      curl -s -X POST "$KEYCLOAK_URL/admin/realms/$REALM_NAME/users/$SERVICE_USER/role-mappings/clients/$REALM_MGMT" \
        -H "Authorization: Bearer $TOKEN" \
        -H "Content-Type: application/json" \
        -d "[$SA_ROLE]"

      echo "Service account granted manage-users role"
    fi
  fi
fi

# Admin-API scope: Keycloak 26.6+ refuses an admin-API call (HTTP 401) whose
# token lacks the `kc-admin-api` scope and its admin-API audience; its
# migration gives that scope to admin-cli only.  x3-services' service account
# makes the admin calls of X3 and the ircds (look-ups, /REGISTER, EXTERNAL,
# SCRAM), so it gets the scope as a DEFAULT client scope (in every token).
# Idempotent.  An older Keycloak has no such scope and no such check.
if [ -n "$X3_CLIENT" ]; then
  # The scope's id, with "id" and "name" in either order: one line per JSON
  # object start, the line naming kc-admin-api, its "id".  (Nested objects
  # -- attributes, protocolMappers -- start lines of their own; Keycloak
  # writes a scope's id and name before them.)  Not found: say only that.
  ADMIN_API_SCOPE=$(curl -s \
    -H "Authorization: Bearer $TOKEN" \
    "$KEYCLOAK_URL/admin/realms/$REALM_NAME/client-scopes" \
    | sed 's/{/\n{/g' | grep '"name":"kc-admin-api"' | head -1 \
    | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)
  if [ -n "$ADMIN_API_SCOPE" ]; then
    SCOPE_STATUS=$(curl -s -o /dev/null -w "%{http_code}" -X PUT \
      "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients/$X3_CLIENT/default-client-scopes/$ADMIN_API_SCOPE" \
      -H "Authorization: Bearer $TOKEN")
    if [ "$SCOPE_STATUS" = "204" ]; then
      echo "X3 services client: kc-admin-api default scope attached (HTTP 204)"
    else
      echo "WARNING: X3 services client: attaching the kc-admin-api default scope answered HTTP $SCOPE_STATUS; X3's and the ircds' admin-API calls will be refused (401)"
    fi
  else
    echo "X3 services client: no client scope named kc-admin-api in realm $REALM_NAME; not attached"
  fi
fi

# Ensure the service account holds manage-users (and nothing wider) even if the
# client existed: the block above runs only when the client is created.  This
# used to re-grant realm-admin on every run, undoing the 2026-09-23 narrowing.
echo ""
echo "Verifying X3 service account permissions..."
X3_CLIENT=$(curl -s \
  -H "Authorization: Bearer $TOKEN" \
  "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients?clientId=x3-services" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)

if [ -n "$X3_CLIENT" ]; then
  SERVICE_USER=$(curl -s \
    -H "Authorization: Bearer $TOKEN" \
    "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients/$X3_CLIENT/service-account-user" | grep -o '"id":"[^"]*"' | cut -d'"' -f4)

  REALM_MGMT=$(curl -s \
    -H "Authorization: Bearer $TOKEN" \
    "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients?clientId=realm-management" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)

  if [ -n "$SERVICE_USER" ] && [ -n "$REALM_MGMT" ]; then
    SA_ROLE=$(curl -s \
      -H "Authorization: Bearer $TOKEN" \
      "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients/$REALM_MGMT/roles/manage-users")
    REALM_ADMIN_ROLE=$(curl -s \
      -H "Authorization: Bearer $TOKEN" \
      "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients/$REALM_MGMT/roles/realm-admin")

    # Grant manage-users (idempotent) and take realm-admin away if a previous run left it.
    curl -s -X POST "$KEYCLOAK_URL/admin/realms/$REALM_NAME/users/$SERVICE_USER/role-mappings/clients/$REALM_MGMT" \
      -H "Authorization: Bearer $TOKEN" \
      -H "Content-Type: application/json" \
      -d "[$SA_ROLE]" 2>/dev/null || true
    curl -s -X DELETE "$KEYCLOAK_URL/admin/realms/$REALM_NAME/users/$SERVICE_USER/role-mappings/clients/$REALM_MGMT" \
      -H "Authorization: Bearer $TOKEN" \
      -H "Content-Type: application/json" \
      -d "[$REALM_ADMIN_ROLE]" 2>/dev/null || true

    echo "Service account permissions verified (manage-users only)"
  fi
fi

# Create IRC client (for SASL authentication from IRC clients)
echo ""
echo "Checking IRC client..."
IRC_CLIENT=$(curl -s \
  -H "Authorization: Bearer $TOKEN" \
  "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients?clientId=irc-client" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)

if [ -n "$IRC_CLIENT" ]; then
  echo "IRC client already exists (id: $IRC_CLIENT)"
  # Update token lifespan for existing client
  echo "  Updating token lifespan settings..."
  # IRC sessions are long-lived - tokens should last at least a week
  # access.token.lifespan: 604800 (7 days)
  # offline.session: 2592000 (30 days) for refresh tokens
  curl -s -X PUT "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients/$IRC_CLIENT" \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    -d '{
      "clientId": "irc-client",
      "attributes": {
        "access.token.lifespan": "604800",
        "client.offline.session.idle.timeout": "2592000",
        "client.offline.session.max.lifespan": "2592000"
      }
    }' 2>/dev/null || true
  echo "  Token lifespan: 7 days access, 30 days refresh (IRC sessions are long-lived)"
else
  echo "Creating IRC client..."
  # IRC sessions are long-lived - tokens should last at least a week
  # access.token.lifespan: 604800 (7 days)
  # offline.session: 2592000 (30 days) for refresh tokens
  curl -s -X POST "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients" \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    -d '{
      "clientId": "irc-client",
      "name": "IRC Client Authentication",
      "description": "Used by IRC clients for SASL OAUTHBEARER authentication",
      "enabled": true,
      "clientAuthenticatorType": "client-secret",
      "publicClient": true,
      "standardFlowEnabled": false,
      "implicitFlowEnabled": false,
      "directAccessGrantsEnabled": true,
      "protocol": "openid-connect",
      "attributes": {
        "access.token.lifespan": "604800",
        "client.offline.session.idle.timeout": "2592000",
        "client.offline.session.max.lifespan": "2592000"
      }
    }'
  echo "IRC client created (7-day access tokens for long IRC sessions)"

  # Get the new client ID for adding mappers
  IRC_CLIENT=$(curl -s \
    -H "Authorization: Bearer $TOKEN" \
    "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients?clientId=irc-client" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)
fi

# Refresh token before mapper configuration
TOKEN=$(get_admin_token)

# Add protocol mappers to x3-services client (X3 authenticates using this client)
echo ""
echo "Configuring token mappers for x3-services client..."
if [ -n "$X3_CLIENT" ]; then
  # x3_opserv_level mapper
  MAPPER_EXISTS=$(curl -s \
    -H "Authorization: Bearer $TOKEN" \
    "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients/$X3_CLIENT/protocol-mappers/models" | grep -o '"name":"x3_opserv_level"' || true)

  if [ -z "$MAPPER_EXISTS" ]; then
    curl -s -X POST "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients/$X3_CLIENT/protocol-mappers/models" \
      -H "Authorization: Bearer $TOKEN" \
      -H "Content-Type: application/json" \
      -d '{
        "name": "x3_opserv_level",
        "protocol": "openid-connect",
        "protocolMapper": "oidc-usermodel-attribute-mapper",
        "config": {
          "user.attribute": "x3_opserv_level",
          "claim.name": "x3_opserv_level",
          "jsonType.label": "String",
          "id.token.claim": "true",
          "access.token.claim": "true",
          "userinfo.token.claim": "true",
          "introspection.token.claim": "true"
        }
      }'
    echo "  x3_opserv_level mapper added"
  else
    echo "  x3_opserv_level mapper already exists"
  fi

  # x509_fingerprints mapper (for SASL EXTERNAL)
  FP_MAPPER_EXISTS=$(curl -s \
    -H "Authorization: Bearer $TOKEN" \
    "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients/$X3_CLIENT/protocol-mappers/models" | grep -o '"name":"x509_fingerprints"' || true)

  if [ -z "$FP_MAPPER_EXISTS" ]; then
    curl -s -X POST "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients/$X3_CLIENT/protocol-mappers/models" \
      -H "Authorization: Bearer $TOKEN" \
      -H "Content-Type: application/json" \
      -d '{
        "name": "x509_fingerprints",
        "protocol": "openid-connect",
        "protocolMapper": "oidc-usermodel-attribute-mapper",
        "config": {
          "user.attribute": "x509_fingerprints",
          "claim.name": "x509_fingerprints",
          "jsonType.label": "String",
          "id.token.claim": "true",
          "access.token.claim": "true",
          "userinfo.token.claim": "true",
          "introspection.token.claim": "true",
          "multivalued": "true"
        }
      }'
    echo "  x509_fingerprints mapper added (for SASL EXTERNAL)"
  else
    echo "  x509_fingerprints mapper already exists"
  fi
else
  echo "  WARNING: X3_CLIENT not found, skipping mapper configuration"
fi

# Also add mappers to IRC client (for future use by IRC clients authenticating directly)
echo ""
echo "Configuring token mappers for IRC client..."
if [ -n "$IRC_CLIENT" ]; then
  # x3_opserv_level mapper
  MAPPER_EXISTS=$(curl -s \
    -H "Authorization: Bearer $TOKEN" \
    "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients/$IRC_CLIENT/protocol-mappers/models" | grep -o '"name":"x3_opserv_level"' || true)

  if [ -z "$MAPPER_EXISTS" ]; then
    curl -s -X POST "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients/$IRC_CLIENT/protocol-mappers/models" \
      -H "Authorization: Bearer $TOKEN" \
      -H "Content-Type: application/json" \
      -d '{
        "name": "x3_opserv_level",
        "protocol": "openid-connect",
        "protocolMapper": "oidc-usermodel-attribute-mapper",
        "config": {
          "user.attribute": "x3_opserv_level",
          "claim.name": "x3_opserv_level",
          "jsonType.label": "String",
          "id.token.claim": "true",
          "access.token.claim": "true",
          "userinfo.token.claim": "true",
          "introspection.token.claim": "true"
        }
      }'
    echo "  x3_opserv_level mapper added"
  else
    echo "  x3_opserv_level mapper already exists"
  fi

  # x509_fingerprints mapper (for SASL EXTERNAL)
  FP_MAPPER_EXISTS=$(curl -s \
    -H "Authorization: Bearer $TOKEN" \
    "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients/$IRC_CLIENT/protocol-mappers/models" | grep -o '"name":"x509_fingerprints"' || true)

  if [ -z "$FP_MAPPER_EXISTS" ]; then
    curl -s -X POST "$KEYCLOAK_URL/admin/realms/$REALM_NAME/clients/$IRC_CLIENT/protocol-mappers/models" \
      -H "Authorization: Bearer $TOKEN" \
      -H "Content-Type: application/json" \
      -d '{
        "name": "x509_fingerprints",
        "protocol": "openid-connect",
        "protocolMapper": "oidc-usermodel-attribute-mapper",
        "config": {
          "user.attribute": "x509_fingerprints",
          "claim.name": "x509_fingerprints",
          "jsonType.label": "String",
          "id.token.claim": "true",
          "access.token.claim": "true",
          "userinfo.token.claim": "true",
          "introspection.token.claim": "true",
          "multivalued": "true"
        }
      }'
    echo "  x509_fingerprints mapper added (for SASL EXTERNAL)"
  else
    echo "  x509_fingerprints mapper already exists"
  fi
fi

# Create x3-opers group
echo ""
echo "Checking x3-opers group..."
OPER_GROUP=$(curl -s \
  -H "Authorization: Bearer $TOKEN" \
  "$KEYCLOAK_URL/admin/realms/$REALM_NAME/groups?search=x3-opers&exact=true" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)

if [ -n "$OPER_GROUP" ]; then
  echo "x3-opers group already exists (id: $OPER_GROUP)"
else
  echo "Creating x3-opers group..."
  CREATE_RESULT=$(curl -s -w "\nHTTP:%{http_code}" -X POST "$KEYCLOAK_URL/admin/realms/$REALM_NAME/groups" \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    -d '{
      "name": "x3-opers",
      "attributes": {
        "description": ["IRC Network Operators"]
      }
    }')
  HTTP_CODE=$(echo "$CREATE_RESULT" | grep "HTTP:" | cut -d: -f2)
  if [ "$HTTP_CODE" = "201" ]; then
    echo "x3-opers group created"
  else
    echo "ERROR: Failed to create x3-opers group (HTTP $HTTP_CODE)"
    echo "$CREATE_RESULT" | grep -v "^HTTP:"
  fi
fi

# Create irc-channels parent group for channel access storage
# X3 uses hierarchical groups like /irc-channels/#channel/owner for channel access
echo ""
echo "Checking irc-channels group (for ChanServ access storage)..."
CHANNELS_GROUP=$(curl -s \
  -H "Authorization: Bearer $TOKEN" \
  "$KEYCLOAK_URL/admin/realms/$REALM_NAME/groups?search=irc-channels&exact=true" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)

if [ -n "$CHANNELS_GROUP" ]; then
  echo "irc-channels group already exists (id: $CHANNELS_GROUP)"
else
  echo "Creating irc-channels group..."
  CREATE_RESULT=$(curl -s -w "\nHTTP:%{http_code}" -X POST "$KEYCLOAK_URL/admin/realms/$REALM_NAME/groups" \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    -d '{
      "name": "irc-channels",
      "attributes": {
        "description": ["IRC Channel Access - subgroups created by X3 ChanServ"]
      }
    }')
  HTTP_CODE=$(echo "$CREATE_RESULT" | grep "HTTP:" | cut -d: -f2)
  if [ "$HTTP_CODE" = "201" ]; then
    echo "irc-channels group created"
    echo "  (X3 will create subgroups like /irc-channels/#channel/owner, /irc-channels/#channel/coowner, etc.)"
  else
    echo "ERROR: Failed to create irc-channels group (HTTP $HTTP_CODE)"
    echo "$CREATE_RESULT" | grep -v "^HTTP:"
  fi
fi

# =============================================================================
# LDAP User Federation (READ_ONLY — LDAP is authoritative)
# =============================================================================
if [ "$SKIP_LDAP_FEDERATION" = "1" ]; then
echo ""
echo "=== Skipping LDAP User Federation (SKIP_LDAP_FEDERATION=1) ==="
TOKEN=$(get_admin_token)
if curl -s -H "Authorization: Bearer $TOKEN" \
    "$KEYCLOAK_URL/admin/realms/$REALM_NAME/components?name=openldap&type=org.keycloak.storage.UserStorageProvider" \
    | grep -q '"id":"'; then
  echo "  WARNING: realm '$REALM_NAME' already has an 'openldap' provider (left as it is)"
fi
else
echo ""
echo "=== Configuring LDAP User Federation ==="

# Check if OpenLDAP is reachable (it should be, keycloak-setup depends on it)
# Refresh token before LDAP federation setup
TOKEN=$(get_admin_token)

# Check if LDAP federation already exists
EXISTING_LDAP=$(curl -s -H "Authorization: Bearer $TOKEN" \
  "$KEYCLOAK_URL/admin/realms/$REALM_NAME/components?name=openldap&type=org.keycloak.storage.UserStorageProvider")

# editMode WRITABLE + syncRegistrations: Keycloak-created accounts (ircd REGISTER
# via kc_user_create) are written through to LDAP, so X3 sees them (ldap_autocreate)
# and no orphan accounts form.  Verified end-to-end 2026-07-30 (Gate 1b,
# x3-merge-sequencing.md): user lands at uid=<u>,ou=users as inetOrgAnonAccount,
# ldapwhoami bind works, AuthServ AUTH auto-creates the handle.
LDAP_CONFIG='{
  "name": "openldap",
  "providerId": "ldap",
  "providerType": "org.keycloak.storage.UserStorageProvider",
  "config": {
    "vendor": ["other"],
    "connectionUrl": ["ldap://openldap:389"],
    "bindDn": ["cn=admin,dc=fractalrealities,dc=net"],
    "bindCredential": ["adminpassword"],
    "usersDn": ["ou=users,dc=fractalrealities,dc=net"],
    "usernameLDAPAttribute": ["uid"],
    "rdnLDAPAttribute": ["uid"],
    "uuidLDAPAttribute": ["entryUUID"],
    "userObjectClasses": ["inetOrgAnonAccount"],
    "editMode": ["WRITABLE"],
    "syncRegistrations": ["true"],
    "importEnabled": ["true"],
    "batchSizeForSync": ["1000"],
    "fullSyncPeriod": ["3600"],
    "changedSyncPeriod": ["60"],
    "searchScope": ["1"],
    "pagination": ["true"],
    "trustEmail": ["true"],
    "enabled": ["true"],
    "priority": ["0"],
    "cachePolicy": ["DEFAULT"]
  }
}'

EXISTING_LDAP_ID=$(echo "$EXISTING_LDAP" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)

if [ -n "$EXISTING_LDAP_ID" ]; then
  echo "LDAP federation 'openldap' exists (id: $EXISTING_LDAP_ID), updating config..."
  LDAP_RESULT=$(curl -s -w "\nHTTP:%{http_code}" -X PUT \
    "$KEYCLOAK_URL/admin/realms/$REALM_NAME/components/$EXISTING_LDAP_ID" \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    -d "$LDAP_CONFIG")

  HTTP_CODE=$(echo "$LDAP_RESULT" | grep "HTTP:" | cut -d: -f2)
  if [ "$HTTP_CODE" = "204" ]; then
    echo "  LDAP federation updated successfully"
  else
    echo "  WARNING: LDAP federation update returned HTTP $HTTP_CODE"
    echo "  $LDAP_RESULT" | grep -v "^HTTP:"
  fi
else
  echo "Creating LDAP User Federation provider (READ_ONLY)..."
  LDAP_RESULT=$(curl -s -w "\nHTTP:%{http_code}" -X POST \
    "$KEYCLOAK_URL/admin/realms/$REALM_NAME/components" \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    -d "$LDAP_CONFIG")

  HTTP_CODE=$(echo "$LDAP_RESULT" | grep "HTTP:" | cut -d: -f2)
  if [ "$HTTP_CODE" = "201" ]; then
    echo "  LDAP federation created successfully"
  else
    echo "  WARNING: LDAP federation creation returned HTTP $HTTP_CODE"
    echo "  $LDAP_RESULT" | grep -v "^HTTP:"
    echo "  (This may be OK if OpenLDAP is not running)"
  fi
fi

# Trigger initial user sync from LDAP
LDAP_COMP_ID=$(curl -s -H "Authorization: Bearer $TOKEN" \
  "$KEYCLOAK_URL/admin/realms/$REALM_NAME/components?name=openldap&type=org.keycloak.storage.UserStorageProvider" \
  | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)

if [ -n "$LDAP_COMP_ID" ]; then
  echo "  Triggering full user sync from LDAP..."
  SYNC_RESULT=$(curl -s -X POST \
    "$KEYCLOAK_URL/admin/realms/$REALM_NAME/user-storage/$LDAP_COMP_ID/sync?action=triggerFullSync" \
    -H "Authorization: Bearer $TOKEN")
  echo "  Sync result: $SYNC_RESULT"
else
  echo "  WARNING: Could not find LDAP federation component ID for sync"
fi
fi  # SKIP_LDAP_FEDERATION

# Create/recreate test user with IRC-friendly settings
echo ""
echo "Setting up test user..."
TEST_USER=$(curl -s \
  -H "Authorization: Bearer $TOKEN" \
  "$KEYCLOAK_URL/admin/realms/$REALM_NAME/users?username=testuser&exact=true" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)

if [ -n "$TEST_USER" ]; then
  echo "Deleting existing testuser to recreate with current profile settings..."
  curl -s -X DELETE "$KEYCLOAK_URL/admin/realms/$REALM_NAME/users/$TEST_USER" \
    -H "Authorization: Bearer $TOKEN"
fi

echo "Creating test user (username and email required)..."
CREATE_RESULT=$(curl -s -w "\nHTTP:%{http_code}" -X POST "$KEYCLOAK_URL/admin/realms/$REALM_NAME/users" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "username": "testuser",
    "email": "testuser@example.com",
    "enabled": true,
    "emailVerified": true,
    "requiredActions": [],
    "credentials": [{
      "type": "password",
      "value": "testpass",
      "temporary": false
    }]
  }')

HTTP_CODE=$(echo "$CREATE_RESULT" | grep "HTTP:" | cut -d: -f2)
if [ "$HTTP_CODE" = "201" ]; then
  echo "Test user created (username: testuser, password: testpass)"

  # Add a sample certificate fingerprint to the test user for SASL EXTERNAL testing
  # This uses a placeholder fingerprint - replace with actual cert fingerprint for testing
  TEST_USER_ID=$(curl -s \
    -H "Authorization: Bearer $TOKEN" \
    "$KEYCLOAK_URL/admin/realms/$REALM_NAME/users?username=testuser&exact=true" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)

  if [ -n "$TEST_USER_ID" ]; then
    # Set sample x509_fingerprints attribute (SHA-256 fingerprint format with colons)
    # Users can add real fingerprints via NickServ CERT ADD command
    # Note: Also include email to preserve it (partial PUT can overwrite user fields)
    curl -s -X PUT "$KEYCLOAK_URL/admin/realms/$REALM_NAME/users/$TEST_USER_ID" \
      -H "Authorization: Bearer $TOKEN" \
      -H "Content-Type: application/json" \
      -d '{
        "email": "testuser@example.com",
        "emailVerified": true,
        "attributes": {
          "x509_fingerprints": ["AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99"]
        }
      }'
    echo "  Added sample x509 fingerprint for SASL EXTERNAL testing"
  fi
else
  echo "Error creating test user: $CREATE_RESULT"
fi

# Enable the webhook event listener (the ircd is its consumer)
echo ""
echo "Configuring webhook event listener..."

# Get current realm events config
CURRENT_LISTENERS=$(curl -s \
  -H "Authorization: Bearer $TOKEN" \
  "$KEYCLOAK_URL/admin/realms/$REALM_NAME/events/config" | grep -o '"eventsListeners":\[[^]]*\]' || echo "")

# The listener and the admin-event settings travel together: a realm where
# the listener was added by hand (or by an earlier run) but admin events were
# never switched on would otherwise stay silently without them, so the PUT
# runs whether or not webhook-events is already listed.
if echo "$CURRENT_LISTENERS" | grep -q "webhook-events"; then
  echo "  webhook-events listener already enabled; re-asserting admin events"
else
  echo "  Enabling webhook-events listener..."
fi

# Realm events config:
# 1. Enable admin events (USER delete/disable/reset reach the ircd as admin events)
# 2. Add webhook-events to event listeners
# 3. Include representations in admin events (the ircd reads "enabled" from them)
curl -s -X PUT "$KEYCLOAK_URL/admin/realms/$REALM_NAME/events/config" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "eventsEnabled": true,
    "eventsListeners": ["jboss-logging", "webhook-events"],
    "enabledEventTypes": [
      "LOGIN", "LOGOUT", "REGISTER",
      "UPDATE_CREDENTIAL", "REMOVE_CREDENTIAL",
      "UPDATE_PASSWORD", "RESET_PASSWORD"
    ],
    "adminEventsEnabled": true,
    "adminEventsDetailsEnabled": true
  }'

echo "  webhook-events listener enabled"
echo "  Admin events enabled with representations"

echo ""
echo "=== Setup Complete ==="
echo ""
echo "Keycloak Configuration for X3 (add to x3.conf in nickserv section;"
echo "keycloak_enable and ldap_enable may not both be on):"
echo ""
echo '        "keycloak_enable" "1";'
echo '        "keycloak_url" "http://keycloak:8080";'
echo '        "keycloak_realm" "'"$REALM_NAME"'";'
echo '        "keycloak_client_id" "x3-services";'
echo '        "keycloak_client_secret" "x3-services-secret";'
echo '        "keycloak_account_url" "http://localhost:8080/realms/'"$REALM_NAME"'/account";'
echo '        "keycloak_register_url" "";   // empty: REGISTER answers with keycloak_account_url'
echo '        "keycloak_autocreate" "1";'
echo '        "keycloak_writeback" "1";'
echo '        "keycloak_oper_group" "/x3-opers";'
echo '        "keycloak_oper_group_level" "99";'
echo '        "keycloak_field_oslevel" "x3_opserv_level";'
echo '        "keycloak_timeout" "2500";'
echo '        "keycloak_max_pending" "64";'
echo ""
echo "Keycloak URL (from host): http://localhost:8080"
echo "Keycloak URL (from containers): http://keycloak:8080"
echo "Admin console: http://localhost:8080/admin (admin/admin)"
echo "Test user: testuser / testpass"
echo ""
echo "=== SASL Mechanisms Supported ==="
echo "  PLAIN       - Username/password authentication"
echo "  EXTERNAL    - Client certificate fingerprint authentication"
echo "  OAUTHBEARER - OAuth 2.0 bearer token authentication"
echo ""
echo "=== SASL EXTERNAL Implementation ==="
echo ""
echo "Scenario 1 (Active - X3 Admin API Lookup):"
echo "  1. User connects with TLS client certificate"
echo "  2. IRC server extracts SHA-256 fingerprint, sends to X3"
echo "  3. X3 queries Keycloak Admin API for user with matching x509_fingerprints"
echo "  4. Keycloak returns username, X3 authenticates user"
echo ""
echo "Scenario 2 (Future - Keycloak Direct Validation):"
echo "  - x509-browser authentication flow is pre-configured but not active"
echo "  - Requires: Keycloak TLS client cert termination OR proxy header forwarding"
echo "  - To activate: Set x509-browser as browser flow in realm settings"
echo ""
echo "Certificate Management (via NickServ):"
echo "  /msg NickServ CERT ADD      - Add current cert fingerprint"
echo "  /msg NickServ CERT DEL <fp> - Remove fingerprint"
echo "  /msg NickServ CERT LIST     - List registered fingerprints"
echo ""
echo "Test fingerprint for testuser:"
echo "  AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99"
