---
description: A frustration prompt (repeated instruction) leads the model to load the refine skill.
tags: [knowledge, refine, positive]
max_turns: 6
timeout_seconds: 120
allowed_tools: [Read, Glob, Grep, Skill]
expected_outcome: The refine skill is invoked and the reply names what went wrong.
---

I already told you twice to keep the answers short, and you wrote a full page again. Why did you ignore that?
