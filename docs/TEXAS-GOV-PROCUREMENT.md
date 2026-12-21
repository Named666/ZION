# Texas Government Go-to-Market: ZION Identity and Pollbook Integration

**Status:** Proposed procurement plan  
**Branch:** `txramp-verifier-sdk`  
**Product premise:** Customer-held identity credentials; ZION supplies an agency-deployed verifier SDK/service. No ZION-operated identity cloud.

## 1. Separate the buyer and use cases

### DPS — voter-registration assistance

The Texas Department of Public Safety (DPS) supports voter-registration opportunities during driver-license transactions. The initial ZION offer to DPS should be a registration-assistance and identity-credential pilot, subject to DPS and county-registrar approval. It must not claim to complete voter registration unless it uses an authorized submission path and the county registrar records the applicant.

Texas's state voter-registration FAQ says new registrations cannot currently be completed online through the state service; applicants complete and submit an application to their county voter registrar. This makes an authorized DPS workflow or registrar integration a prerequisite for any electronic submission claim.

### Secretary of State / counties / existing ePollbook vendors — polling-place check-in

Texas's Secretary of State (SOS) certifies electronic pollbook systems annually. A new ePollbook or a configuration change must pass the applicable certification process before election use. County election officials procure/adopt the pollbook system; SOS administers the certification process.

For the first election product, position ZION as a privacy-preserving verifier integrated into an existing certified ePollbook vendor's product. This reduces the initial system scope but does not bypass certification: the integration/configuration must be presented to SOS and certified as required.

## 2. Certification and contract gates

1. Select a sponsoring public entity and a specific use case (registration assistance, roster lookup, or check-in).
2. Obtain the relevant official process requirements and technical standards from DPS, the county registrar, and/or SOS.
3. Agree on the complete configuration boundary, including device, ZION module, roster feed, offline behavior, synchronization, logs, signing keys, update process, and any vendor/cloud components.
4. Build and document against the current Texas Electronic Pollbook Functional Standards, Test Cases, Technical Matrix, and forms if the product is used for check-in.
5. Complete the technical examination by a NIST-certified testing laboratory and SOS functional examination as required.
6. Obtain current certification and annual recertification before the certified configuration is used in an election.
7. Follow the relevant government procurement and contract process. Texas SOS says system acquisition contracts require SOS approval; a pollbook integration should not be represented as election-ready before its certification status is established.

## 3. Texas procurement readiness

- Register the company in the Texas Comptroller's Centralized Master Bidders List (CMBL) if useful for receiving bid notices. CMBL is not a universal prerequisite to doing business with Texas, but state agencies use it for vendor notifications based on selected NIGP class/item codes and delivery regions.
- Identify accurate NIGP codes for software, election technology, identity verification, integration, and support only after checking the official code book.
- Monitor the Electronic State Business Daily (ESBD) for state and local solicitations.
- DPS says its open-market solicitations are posted in the DPS Online Bid Room and ESBD; it does not respond to vendor cold-call emails. Use the listed procurement channels and solicitation contacts.
- For county ePollbook adoption, identify the election administrator and county procurement process; consider an integration partnership with an incumbent certified ePollbook vendor.
- Do not claim TX-RAMP or SOS certification until the specific service/configuration has received it.

## 4. Security and evidence package to prepare

For an agency-deployed SDK/service, prepare:

- System and data-flow diagrams, including offline and inter-polling-location sync flows.
- Product security architecture and threat model.
- Software bill of materials (SBOM), dependency/licensing inventory, release signing and provenance.
- Secure configuration, key management, trust-bundle update and revocation/status procedures.
- Vulnerability disclosure, patch, support, incident notification, and end-of-support policies.
- Access-control and audit design, including privacy-preserving logs and retention.
- Test evidence for invalid, expired, replayed, wrong-election, and offline proofs.
- Role/responsibility table distinguishing ZION product controls, agency controls, ePollbook vendor controls, and hosting-provider controls.
- TX-RAMP materials only for any in-scope hosted cloud service that processes agency data; SDK distribution alone is not a TX-RAMP certification.

## 5. Product claims

Safe product claim after implementation: “ZION verifies an authority-issued, customer-held credential for a defined election workflow and returns a minimal result to the certified agency system.”

Do not claim that ZION alone registers voters, determines legal eligibility, accepts voters, casts or counts ballots, or proves a voter's selections. A check-in receipt can confirm check-in only. Never link a named voter or their ZION key to their ballot choices.
