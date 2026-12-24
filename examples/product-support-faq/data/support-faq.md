# Enterprise Platform Support & Integration FAQ
Source: Self-authored example knowledge base for AI Framework
License: MIT

## Single Sign-On (SSO) and SAML 2.0 Configuration
To configure SAML 2.0 SSO with Okta, Entra ID, or Google Workspace, navigate to Admin -> Security -> Identity Providers. Upload your IdP metadata XML and map the `email`, `firstName`, and `groups` attributes. Enforce SSO-only login after testing with a non-admin break-glass account. SAML assertion certificates must be rotated at least 14 days before expiration.

## API Rate Limits and Backoff Policy
Standard API keys allow 600 requests per minute per workspace and 100 concurrent connections. Enterprise workspaces can request up to 3,000 requests per minute. When throttled, the API returns HTTP 429 with a `Retry-After` header in seconds. Clients should implement exponential backoff with jitter and respect `X-RateLimit-Remaining`.

## Webhook Delivery and Signature Verification
Webhooks are delivered with an HMAC-SHA256 signature in the `X-Platform-Signature` header using your workspace webhook secret. Always verify the raw request body using constant-time comparison and reject timestamps older than 5 minutes to prevent replay attacks. Failed deliveries (non-2xx responses) are retried up to 6 times over 24 hours.

## Role-Based Access Control (RBAC)
Supported workspace roles are Viewer (read-only dashboards and search), Editor (create and update integrations and datasets), and Admin (billing, SSO, audit logs, and API key rotation). Service accounts should be granted the least-privilege role scoped to specific collections.

## Incident Severity and SLA Targets
Severity 1 (complete production outage): 15-minute initial response, continuous updates every 30 minutes, 99.95% monthly uptime SLA. Severity 2 (degraded performance or major feature broken): 1-hour response. Severity 3 (minor issue or how-to question): 1 business day response.
