---
id: tag-every-binding-rule-with-who-decided-it
title: Tag every binding rule with who decided it, or agent convenience rules harden into requirements
scope: [agent-process]
requires: {}
status: active
since: 2026-12-14
provenance: [contrib-2]
corroborated: 1
---
Agents write safety and scope rules to get through a task. Later agents read them as owner requirements, and features end up blocked by constraints nobody asked for.

**How to apply:**

- Mark each rule's origin: LAW or contract, OWNER, SPEC, or AGENT.
- State the order of precedence in the file agents load. An agent rule never restricts an owner decision or the spec.
- Sweep periodically: classify every binding rule, drop the agent rules that conflict (keeping any real duty underneath), and flag unverified legal claims for the owner.
- Removing a rule that guards privacy or safety still gets its normal high-risk review.

Incident: a sweep voided eight agent-made restrictions, among them a sharing feature switched off in production that the specs called for. Separately, an agent's own "no agent sign-in" rule had been read as the owner's.

Related: [[a-constraints-author-determines-its-authority]].
