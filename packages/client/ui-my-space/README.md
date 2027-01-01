---
description: "Open the personal space address above Settings without leaving the current conversation."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-my-space

English | [中文](README.zh.md)

## Summary

My space opens the current site's `/spaces` page in a separate tab. The personal space gateway checks the browser's authorization and shows the address and Copy button. The conversation stays open. The collapsed sidebar keeps the same action as an icon.

## Use this package

Build the Client package and include it in the Web bundle. The personal space pool sets `APUS_PERSONAL_SPACES=1` at Host startup. Leave this variable unset on sites without the personal space gateway. The Cordis entry `ui-my-space` can be disabled independently.

## Understand the implementation

The plugin contributes `my-space` to `sidebar.footer.action` and removes its action and localized labels when unloaded. It neither reads cookies nor constructs a space identifier. The new tab receives no opener or referrer. No `./invariant` companion is needed: the plugin owns no second copy of space membership or session state.

## Model Experience

None, as the browser opens a page without adding model inputs, tools or tokens.

#### KV Cache effect

None. Opening the gateway does not dispatch a model request.

## Known Limitations and Deferred Work

- The deployment must serve `/spaces` at the same origin and the browser must allow a user gesture to open a tab.
- When browser authorization expires or is missing, the URL alone cannot restore access.
