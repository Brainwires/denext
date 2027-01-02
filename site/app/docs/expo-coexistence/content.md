---
title: Expo coexistence
slug: expo-coexistence
lead: Keep Expo's native iOS and Android projects (Expo Prebuild, EAS Build, Submit, and Update) untouched while running your web, desktop, or typed API backend on denext.
---

You do not have to replace Expo's native pipeline to adopt denext. Coexistence lets your existing
Expo app keep `ios/` and `android/` under Metro, `expo prebuild`, `expo-dev-client`, and EAS Build
/ Submit / Update while denext powers your web build, desktop target, or typed API backend.

## 1. Migrate in coexistence mode (`--keep-native`)

Run `denext migrate --from expo --keep-native` in your Expo project:

```sh
denext migrate --from expo --keep-native
```

What `--keep-native` does:

- Leaves `ios/` and `android/` untouched — Expo Prebuild, `expo run:ios` / `expo run:android`,
  `expo-dev-client`, and EAS Build / Submit / Update keep owning them.
- Writes `denext.config.ts` (`mode: "spa"`, `reactNative: true`) and `deno.json` for fast web
  development (`denext task dev`), static web export (`denext task export`), and optional desktop
  packaging (`--desktop`).
- Skips `capacitor.config.ts`, `mobile:*` tasks, and Capacitor `.gitignore` entries when you only
  want Expo to build native binaries.

If you also want a side-by-side Capacitor shell without touching Expo's native folders, combine
`--keep-native` with `--enable-capacitor` (or `--capacitor-dir <dir>`):

```sh
denext migrate --from expo --keep-native --enable-capacitor
# Capacitor native projects go under capacitor/ios and capacitor/android
# while Expo keeps ios/ and android/ untouched.
```

Preview what will change before writing anything:

```sh
denext migrate --from expo --keep-native --check
```

## 2. Call a denext backend from Expo / Metro

Import the thin, zero-Deno-dependency client entrypoint `denext/expo/client` (or
`@denext/denext/expo/client` via JSR). It uses only standard Web APIs (`fetch`, `URL`, `Headers`,
`crypto`) and pulls in no Deno APIs, Node built-ins, or DOM reconciler, so Metro and Hermes bundle
it directly.

```ts
// lib/api.ts (in your Expo / Metro app)
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import { createApiClient, expoSecureStoreAdapter, nativeSession } from "@denext/denext/expo/client";
import type { ApiSchema } from "../../server/.denext/api.ts";

const API_BASE = "https://api.example.com";

export const session = nativeSession({
  base: API_BASE,
  redirectUri: "myapp://auth/callback",
  storage: expoSecureStoreAdapter(SecureStore),
});

export async function signInWithBrowser(): Promise<void> {
  await session.signIn(async (authUrl) => {
    const result = await WebBrowser.openAuthSessionAsync(
      authUrl,
      "myapp://auth/callback",
    );
    if (result.type !== "success") throw new Error("Sign-in cancelled");
    return result.url;
  });
}

export const api = createApiClient<ApiSchema>({
  base: API_BASE,
  auth: session,
});
```

On the denext server, enable native sessions in `denextAuth` and register your Expo callback URI:

```ts
// server/auth.ts
import { denextAuth } from "@denext/auth";

export const auth = denextAuth({
  native: {
    redirectUris: ["myapp://auth/callback"],
  },
  // ...providers & adapter
});
```

Every `api("/api/...", "GET", ...)` call from Expo automatically attaches the bearer access token,
rotates expired tokens once via single-flight refresh (persisted in `expo-secure-store`), and stays
fully type-checked against your server's `.denext/api.ts` schema.

## 3. Recommended monorepo layout

```text
my-app/
├── apps/
│   ├── server/          # denext App Router + defineApi + denextAuth({ native })
│   └── mobile/          # Expo app (ios/, android/, eas.json, Metro + denext/expo/client)
└── packages/
    └── shared/          # Shared Zod / Standard Schema types
```

- **Native iOS & Android:** built and shipped with `expo prebuild`, `eas build`, `eas submit`, and
  `eas update`.
- **Web & Desktop (optional):** built with `denext task dev` / `denext task export` using
  `--keep-native`.
- **API & Auth:** served by denext with `defineApi` and `denextAuth({ native })`, consumed from
  Expo via `denext/expo/client`.

See also: [React Native / Expo apps](/docs/react-native), [Coming from React Native](/docs/coming-from-react-native),
[Typed API](/docs/typed-api), and [Auth](/docs/auth).
