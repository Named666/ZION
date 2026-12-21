# Texas Voter Registration and Pollbook Integration Profile

**Status:** Proposed product profile  
**Target:** Texas voter-registration assistance and polling-place electronic pollbook integration  
**Related:** `VERIFIER-SDK-TXRAMP.md`

## Product boundary

ZION provides a customer-held identity credential and a verifier SDK. The SDK may be integrated into an election authority's voter-registration workflow or into a certified electronic pollbook (ePollbook). ZION is not the voter-registration authority, statewide voter registry, election administrator, ballot-casting system, ballot tabulator, or central identity cloud.

The credential is evidence that a trusted issuer made a particular claim. It does not itself enroll a voter, decide legal eligibility, mark a voter as accepted, issue a ballot, or prove how a voter voted. The competent election authority remains responsible for registration and election decisions.

## Registration in Texas

Texas's official voter-registration FAQ says a person cannot register to vote online through the state service; the standard route is to complete an application and mail it to the local county voter registrar. DPS driver-license offices also provide voter-registration opportunities during driver-license transactions under the NVRA.

Therefore, a ZION registration flow may:

- Help a person understand and complete a registration application.
- Produce a printable application and direct the person to the correct county registrar and submission route.
- Support an officially approved integration with DPS or a county registrar, if the authority authorizes that integration and its electronic submission method.

The app must not show a person as registered until the county registrar has accepted/recorded the registration through the official process. A ZION proof of identity or citizenship is not itself voter registration.

## Polling-place check-in

A Texas ePollbook is an electronic device used to accept voters under Election Code Chapter 63. The Secretary of State (SOS) certifies the ePollbook system; the system is subject to annual certification/recertification. The SOS certification process includes a technical examination by a NIST-certified testing laboratory and an SOS functional examination, and certification applies to the specific configuration examined.

Election Code §31.014 sets functional requirements, including:

- Producing an electronic list of voters accepted to vote for election officials.
- Displaying the voter's original signature in accordance with §63.002.
- Accepting a voter even when the device is offline.
- Providing the full county registered-voter list with each voter's territorial-unit identifier.
- Timestamping voter acceptance and recording the voter's unique identifier.
- Supporting timestamp transmission between polling locations where countywide polling is used or there is more than one early-voting location.
- Producing the required reports and transfer data.

ZION must therefore be designed as an integration component of an SOS-certified ePollbook configuration. It cannot independently replace the county voter list, the election official's acceptance workflow, signature handling, official check-in record, or required offline and synchronization behavior. Any change to the certified configuration must follow SOS certification/recertification procedures.

## Role for ZION proof verification

If adopted by the election authority, a ZION credential can provide a privacy-preserving proof that the person presenting it controls a key bound to an authority-issued credential or satisfies a requested predicate. The pollbook still validates the person against its official election roster and applies the election authority's acceptance rules.

For polling-place operation:

- Keep customer private keys and credentials in the customer's wallet.
- Verify locally on the pollbook or on an authority-controlled service within the certified deployment.
- Provision the required issuer trust keys, policy, and credential-status material to the deployment before use.
- Define freshness, revocation, device loss, and offline fallback behavior with the authority.
- Use election-scoped challenges/nullifiers where the selected proof system supports them; do not use a global, reusable identifier as the check-in token.
- Record the check-in outcome only through the certified pollbook workflow and preserve the official unique voter identifier and timestamps required by law.
- Keep any optional confirmation separate from ballot selections and ballot records.

An app-generated green check must not bypass pollbook acceptance or be represented as an official registration/check-in record unless the certified system and election authority define it that way.

## What "verify their vote" can mean

ZION may show a confirmation that the voter was accepted/checked in if the certified pollbook and election authority expose an approved receipt. It must not create a record connecting a named voter or their identity key to ballot selections.

A check-in confirmation is not proof that a ballot was cast, counted, or tabulated. A ballot-counting confirmation is a separate election-system function. Any voter-facing confirmation beyond check-in must be designed and approved so it does not defeat Texas's secret-ballot protections or expose identity-to-ballot linkage.

## TX-RAMP relationship

The pollbook certification path and TX-RAMP are separate:

- The ZION SDK by itself is not a TX-RAMP-certified cloud service.
- A county/DPS deployment operated inside an agency environment is assessed and controlled by the responsible agency, with applicable cloud providers and hosted components handled under the agency's TX-RAMP and security requirements.
- If ZION operates a cloud verifier, registration API, issuer/status registry, or other service that processes state-agency data, that hosted service needs a separate TX-RAMP scope determination and may require its own certification.
- A service that only distributes public software releases is not the voter-proof verifier and must not receive registration data, proof presentations, or check-in events.

No TX-RAMP or SOS certification claim is made by this proposed profile.

## Release gates

Do not claim election readiness until all of these are true:

1. A Texas election authority sponsors and defines the registration/check-in use case.
2. The authority defines which issuer is trusted, what the credential asserts, and how the voter is matched to the official roster.
3. The authority selects the credential format, ZK proof scheme, key-binding model, and status/revocation process.
4. The integration is mapped against the current Texas ePollbook functional standards, technical matrix, forms, and tests.
5. Offline acceptance, countywide/multi-location synchronization, signature handling, duplicate check-in, fallback, accessibility, and recovery are demonstrated.
6. The complete ePollbook configuration completes the SOS certification process, annual recertification, and county adoption/contract steps before deployment.
7. Security, privacy, election-records retention, and audit handling are reviewed with the election authority.

Until these gates are met, this is a proposed identity integration profile, not a certified election product.
