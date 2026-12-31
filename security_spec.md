# Security Specification — কাজী স্টোর (Single-Owner Demand Report)

## 1. Data Invariants
1. **Single Authorized Owner**: Only the verified Google account matching `kazistore.mfs@gmail.com` (`request.auth.token.email_verified == true`) may read, list, create, update, or delete any document in `/demandEntries/{entryId}` or `/settings/{settingId}`.
2. **Default Deny**: All unspecified collections and paths are denied (`allow read, write: if false;`).
3. **Owner UID Integrity**: Every document's `ownerId` must equal `request.auth.uid` on create and remain strictly immutable on update.
4. **Strict Schema & Bounds**: No undeclared/shadow fields allowed (`hasAll` + `hasOnly` on create, `affectedKeys().hasOnly(...)` on update). All strings enforce explicit `.size()` caps matching `firebase-blueprint.json`.
5. **Temporal Integrity**: `createdAt` and `updatedAt` must strictly equal `request.time` on create; `createdAt` is immutable on update and `updatedAt` must equal `request.time`.
6. **Path ID Hardening**: Document IDs (`entryId`, `settingId`) must match `^[a-zA-Z0-9_\-]+$` and be at most 128 chars on `get`, `create`, `update`, `delete`.

## 2. The "Dirty Dozen" Attack Payloads (All Must Return PERMISSION_DENIED)
1. **Unauthenticated read** of `/demandEntries/abc123` (`request.auth == null`).
2. **Unauthenticated write** to `/demandEntries/abc123`.
3. **Unauthorized signed-in user read** (`email: 'other@gmail.com'`, `email_verified: true`).
4. **Spoofed unverified owner email** (`email: 'kazistore.mfs@gmail.com'`, `email_verified: false`).
5. **Blanket list query** without `where('ownerId', '==', uid)` matching owner rule.
6. **Identity spoofing on create**: `ownerId: 'different-uid'`.
7. **Shadow field injection on create**: extra field `{ isAdmin: true }`.
8. **Shadow field injection on update**: extra field `{ role: 'superadmin' }`.
9. **Immutable field mutation on update**: changing `ownerId` or `createdAt`.
10. **Client-forged timestamp**: `createdAt: '2020-01-01T00:00:00Z'` instead of `request.time`.
11. **Value poisoning on update**: `{ qty: -5 }` or `{ qty: 999999 }` or `{ name: 'x'.repeat(200) }`.
12. **ID poisoning on create**: document ID containing spaces, slashes, or length > 128 chars.
