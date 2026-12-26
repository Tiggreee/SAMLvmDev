# SAML 2.0 Integration Guide

For the IT administrator who connects their identity provider (IdP).

## Before you start

Ask for the four values shown in step 1 of the administration console. In this
guide the organization is `acme` and the service is `https://sso.example.com`.

| Value | Example |
|-------|---------|
| Entity ID (Audience) | `https://sso.example.com` |
| ACS URL (Reply URL, Single sign-on URL) | `https://sso.example.com/saml/t/acme/acs` |
| Logout URL | `https://sso.example.com/saml/t/acme/slo` |
| Metadata | `https://sso.example.com/saml/t/acme/metadata` |

The ACS URL is specific to your organization. The general `/saml/acs` endpoint
rejects your responses.

## 1. Create the application

Create a SAML 2.0 application in your IdP. Upload the metadata if the IdP accepts
it; otherwise enter the values by hand.

- Name ID format: email address.
- Assertion signature: required, SHA-256.
- Response binding: HTTP-POST.

## 2. Send the attributes

| Data | Accepted attribute names |
|------|--------------------------|
| Email | `email`, `mail`, or `http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress` |
| First name | `firstName`, `givenName`, or `.../claims/givenname` |
| Last name | `lastName`, `sn`, or `.../claims/surname` |
| Groups | `groups`, `http://schemas.xmlsoap.org/claims/Group`, or `http://schemas.microsoft.com/ws/2008/06/identity/claims/groups` |

Without an email attribute, the Name ID is used. Entra ID sends group object IDs
by default, not names.

## 3. Return your metadata

Send the URL or the XML of your IdP metadata. It must include the entity ID, an
HTTP-Redirect sign-on URL, and the signing certificate.

## 4. Test

- From the service: `https://sso.example.com/saml/t/acme/login?idp=<identifier>`,
  where the identifier is the one registered in the console.
- From your IdP: open the application tile.

Assign the application to the test user first.

## Certificate renewal

Send the new metadata before the current certificate expires. If it contains both
certificates, sign-in continues without interruption.

## Troubleshooting

| Message | What to check |
|---------|---------------|
| `Invalid audience` | The Entity ID must match exactly |
| `Invalid recipient` | The ACS URL must be the one for your organization |
| `FAILED_TO_VERIFY_SIGNATURE` | The certificate changed: send the new metadata |
| `ERR_SUBJECT_UNCONFIRMED` | The clocks differ by more than a minute |

Support: hola@tigrelabs.xyz
