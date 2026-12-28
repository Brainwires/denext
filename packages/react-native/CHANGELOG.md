# Changelog

## 0.1.0

- Extracted the React Native shell overlay, virtualized list adapters (`FlatList`, `SectionList`, `VirtualizedList`, `FlashList`, `LegendList`), compositor animation runtimes, and community package stand-ins from `@denext/denext` into `@denext/react-native`, depending only on `@denext/runtime`, `@denext/mobile`, and `@denext/virtual`.
- Broke the `expo` ↔ `react-native-compat` import cycle by moving `hostView`, `hasReactNative`, `flattenStyle`, `viewStyle`, `blurStyle`, and `NativeMap` into `@denext/react-native/compat/internal/`.
