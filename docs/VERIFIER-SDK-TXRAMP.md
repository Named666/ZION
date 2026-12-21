# ZION Verifier SDK and Agency-Deployed Service Profile

**Status:** Proposed architecture  
**Branch:** `txramp-verifier-sdk`  
**Purpose:** Define ZION's privacy-preserving proof verification product without creating a ZION-operated identity cloud.

## 1. Decision

ZION will provide a verifier SDK that a relying party can embed in its backend. ZION may also provide a small, optional verifier HTTP service that the relying party deploys and operates inside its own environment.

ZION will not require a central identity database or central verification service. The customer controls their identity key and keeps their credential and private attributes in their wallet. A trusted issuer creates credentials; ZION does not claim that key possession alone proves a person's civil identity.

The Nostr relay is not the proof transport or proof store. Nostr may help users discover services or exchange non-sensitive protocol messages, but presentations and proof payloads must not be published as ordinary relay events.

## 2. Deployment choices

### 2.1 Embedded SDK (preferred first integration)

The relying party calls the verifier inside its own server process. The relying party controls the HTTP boundary, authentication, policy, response, storage, and hosting environment. ZION distributes code and versioned verification materials.

A browser may construct a proof and perform an early local check for user experience. A browser controlled by the presenter is not an authoritative place to make the relying party's access decision.

### 2.2 Agency-deployed verifier service (optional)

A small HTTP service wraps the same verifier SDK for applications that prefer a separate process. It is deployed in an agency-controlled environment, behind the agency's network controls. The agency owns operation, secrets, policies, logs, monitoring, backups, incident response, and its cloud-provider relationships.

The service is not a multi-tenant ZION endpoint. It does not call home to a ZION identity database.

### 2.3 ZION-operated hosted service (out of scope for this profile)

If ZION later operates a shared hosted verifier for Texas agency data, that becomes a separately scoped cloud service. It needs its own service boundary and TX-RAMP assessment path. This profile makes no certification claim for such a service.

## 3. Verification flow

1. A relying party creates a request containing a policy identifier, audience, purpose, fresh unpredictable challenge, and expiry.
2. The customer wallet creates a presentation proving the requested predicates and binding the presentation to the request and a customer-controlled key or appropriately scoped pseudonym.
3. The relying party backend submits the presentation and request context to the verifier SDK/service.
4. The verifier checks the proof with an explicitly allowed proof format, circuit or verification key, issuer trust material, and credential status/revocation policy.
5. The verifier returns a minimal result. The relying party makes the authorization decision and issues its own short-lived session or access token.

A valid proof establishes only the statement encoded by the proof system. The relying party must separately decide whether the issuer and claim are trusted for the requested purpose.

## 4. Verifier interface boundary

The initial interface should be small and provider-neutral:

```js
const verifier = createVerifier({
  proofAdapters,
  issuerTrust,
  credentialStatus,
  replayStore,
  auditSink,
  policy
});

const result = await verifier.verify(presentation, {
  audience,
  purpose,
  policyId,
  challenge,
  expiresAt
});
```

The function names are illustrative. The final API must use concrete, versioned types and error semantics.

Required behavior:

- Reject malformed, oversized, expired, replayed, wrong-audience, or wrong-policy presentations.
- Accept only explicitly configured proof systems, circuits, schemas, issuers, and verification keys.
- Bind the proof to the request challenge and to the intended relying party and purpose.
- Apply an explicit credential status/revocation freshness policy. Do not silently accept stale status data.
- Return a minimal decision and assurance metadata; do not return hidden claims or raw credential material.
- Avoid detailed externally visible failures that create a proof-validity or credential-enumeration oracle.
- Bound CPU, memory, recursion/depth, and input sizes to resist denial-of-service through expensive proofs.
- Make trust material, supported proof formats, and policy versions inspectable and auditable.

The SDK must allow agencies to supply their own trust bundles, status source, replay store, policy engine, and audit sink. The SDK must not silently choose global issuers or send proof data to a ZION endpoint.

## 5. Data minimization and key handling

- Keep credentials and private attributes in the customer's wallet.
- Do not persist presentations or proofs by default.
- Do not log proof bytes, private claims, wallet secrets, or reusable bearer material.
- Log only what the relying party needs for security and audit: decision, time, verifier/policy version, proof format, issuer reference, status-check result, and a suitably scoped request or subject reference.
- Do not use a long-lived Nostr public key as a universal subject identifier by default. Prefer a holder-binding method that avoids cross-service correlation, such as relying-party-scoped pseudonyms, when supported by the chosen proof system.
- If the relying party needs replay protection, use a short-retention agency-controlled replay store keyed by a challenge or non-reversible request digest.
- Keep audit records of authorization decisions separate from immutable public Nostr data.

Zero-knowledge does not mean the verifier sees no data. The proof and its public inputs are visible to the verifier, and stable identifiers, timing, issuer/status requests, or logs can still create correlation.

## 6. TX-RAMP deployment profile

TX-RAMP is service-specific and applies to cloud services that store or process state agency data. The contracting agency determines applicability and required impact level. This profile does not assert that ZION or an agency deployment is TX-RAMP certified.

For an agency-deployed service:

- Provide a versioned software package with release provenance, dependency inventory/SBOM, vulnerability disclosures, secure configuration guidance, and a documented update process.
- Document the agency-side boundary: application process, ingress, trust/status data, replay store, logs, deployment pipeline, secrets, backups, monitoring, and external dependencies.
- Document control ownership clearly. The agency and its cloud providers operate the deployment controls; ZION supplies product and development evidence within its control.
- Do not mark agency or cloud-provider controls as inherited without the agency confirming the exact service, authorization scope, and inheritance evidence.
- Support least-privilege administration and integration with agency workforce identity/MFA. Customer proof authentication is not workforce administrator authentication.
- Give operators explicit controls for data retention, audit redaction, trust-bundle changes, revocation freshness, and fail-closed behavior.
- Provide a deployment profile that can be assessed against the current TX-RAMP baseline workbook selected for the agency's impact level.

The TX-RAMP service boundary and the agency's responsibility must be confirmed with agency security staff. Delivering a self-hosted binary does not by itself prove that the deployment is out of scope; a custom-developed application exception is not a general exemption for configured commercial software, and underlying cloud services remain subject to applicable requirements.

## 7. ID2020 requirements carried by the profile

The verifier supports, but does not itself provide, the identity lifecycle:

- Multiple issuers and credentials, with verifiable issuer and subject binding.
- Proofing method and assurance metadata supplied by issuers and interpreted under a trust framework.
- Credential status and revocation checks.
- Selective disclosure and unlinkable presentations where the selected proof scheme supports them.
- Wallet-side key control, with a separately defined recovery and key-rotation model.
- Consent, access history, correction, and redress at the relying-party/issuer layer where relevant.

No biometric collection, identity proofing, credential issuance, or universal identity registry is added to the verifier by default.

## 8. Decisions required before selecting cryptographic dependencies

1. Which credential representation and issuer ecosystem will ZION support?
2. Which concrete ZK proof system and credential-signing scheme will be interoperable with the expected issuers and wallets?
3. How are issuer trust anchors governed, updated, and removed?
4. Which revocation/status mechanism is required, and what freshness/outage behavior is acceptable?
5. What does the relying party need to authorize, and which public inputs or scoped pseudonyms are necessary?
6. Which agency deployment profile and control baseline should the first integration target?

Until these are answered, the SDK should expose a narrow verifier-adapter boundary and must not claim production proof interoperability or TX-RAMP certification.
