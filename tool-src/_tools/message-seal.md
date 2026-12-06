---
title: "Message Seal"
summary: "Encrypt a sample message with AES-GCM. Inspect its nonce, ciphertext and authentication tag, then change a byte and see what the recipient can recover."
status: active
tool_type: webapp
date: 2026-12-06
last_modified: 2026-12-06
featured: false
legacy_redirect: false
tags: [cryptography, learning, encryption]
tech: [JavaScript, HTML, CSS]
links:
  live: "/tools/message-seal.html"
---

Seal the same sample twice and inspect the public packet fields. Send the original packet, then flip a ciphertext bit, change the public label or use a different key. Your browser performs real AES-GCM encryption and authentication.

Read the accompanying article, [When an encryption upgrade means opening the cabinet](https://tedt.org/When-an-Encryption-Upgrade-Means-Opening-the-Cabinet/).
