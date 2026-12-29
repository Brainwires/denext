/**
 * The React Native mode overlay: denext's implementations of the React Native APIs that
 * react-native-web mocks, leaves unfinished, or backs only with browser APIs a web view lacks.
 * React Native mode (`reactNative` in `denext.config.ts`) keeps the app's pinned
 * react-native-web and replaces each of these modules inside it with the export of the same
 * name here, so `import { Keyboard } from "react-native"`, react-native-web's own internals
 * (its `FlatList` builds a `RefreshControl`, its `ScrollView` reads `Platform`) and deep
 * `react-native/Libraries/…` imports all get denext's; every other name still comes from
 * react-native-web. The React Native names react-native-web does not export at all
 * (`PermissionsAndroid`, `ToastAndroid`, `ActionSheetIOS`, `DevSettings`, `PlatformColor`,
 * `DynamicColorIOS`, `RootTagContext`, and the `useAnimatedValue` family through
 * {@linkcode createAnimatedHook}) are added to react-native-web's entry from here.
 *
 * The components take react-native-web's `View` from the replaced module
 * ({@linkcode createKeyboardAvoidingView}, {@linkcode createRefreshControl}), so this module
 * never imports react-native-web itself. It is a prebuilt runtime entry
 * (`denext/react-native`), sharing the app's one denext instance, and is not a public
 * entrypoint: apps import `react-native`.
 *
 * @module
 */

export {
  type AccessibilityChangeEventName,
  AccessibilityInfo,
  type AccessibilityInfoStatic,
  type AnnouncementFinishedEvent,
} from "./accessibility-info.ts";
export {
  ActionSheetIOS,
  type ActionSheetIOSOptions,
  type ActionSheetIOSStatic,
  type ShareActionSheetError,
  type ShareActionSheetIOSOptions,
} from "./action-sheet-ios.ts";
export { Alert } from "./alert.ts";
export { withAppRegistry } from "./app-registry.ts";
export {
  AppState,
  type AppStateEvent,
  type AppStateStatic,
  type AppStateStatus,
} from "./app-state.ts";
export { BackHandler, type BackHandlerStatic, type BackPressHandler } from "./back-handler.ts";
export {
  type AnimatedNodeKind,
  type AnimatedNodes,
  createAnimatedHook,
  DevSettings,
  type DevSettingsStatic,
  RootTagContext,
} from "./core-extras.ts";
export {
  DeviceInfo,
  type DeviceInfoConstants,
  type DeviceInfoStatic,
  type DisplayMetrics,
  type FlowEnumMethods,
  ReactNativeVersion,
  UTFSequence,
  VirtualViewMode,
  withLayoutAnimationStatics,
  withLogBoxStatics,
} from "./core-statics.ts";
export {
  Networking,
  type NetworkingEvent,
  type NetworkingResponseType,
  type NetworkingStatic,
} from "./networking.ts";
export {
  type PressabilityConfig,
  type PressabilityEventHandlers,
  type PressEvent,
  usePressability,
} from "./pressability.ts";
export {
  Clipboard,
  type ClipboardStatic,
  Share,
  type ShareAction,
  type ShareContent,
  type ShareOptions,
  type ShareStatic,
  Vibration,
  type VibrationStatic,
} from "./device-apis.ts";
export {
  AppTheme,
  type AppThemeStatic,
  ColorWithSystemEffectMacOS,
  createDesktopView,
  createFlyout,
  createGlyph,
  createPopup,
  type DesktopDragEvent,
  type DesktopDraggedFile,
  type DesktopFlavor,
  type DesktopViewProps,
  DynamicColorMacOS,
  EventPhase,
  type FlyoutProps,
  type GlyphProps,
  HandledEventPhase,
  type HandledKeyEvent,
  type HighContrastChangedEvent,
  type HighContrastColors,
  type Placement,
  supportKeyboard,
  type SystemEffectMacOS,
} from "./desktop.ts";
export { I18nManager, type I18nManagerConstants, type I18nManagerStatic } from "./i18n-manager.ts";
export { reactNativeFontScale, withFontScaleRatio, withFontScaling } from "./font-scaling.ts";
export {
  pickImageScale,
  resolveAssetSource,
  type ResolvedAssetSource,
  withImageStatics,
} from "./image-scale.ts";
export { withImageProps } from "./image-props.ts";
export {
  createKeyboardAvoidingView,
  Keyboard,
  type KeyboardEvent,
  type KeyboardEventEasing,
  type KeyboardEventName,
  type KeyboardLayoutEvent,
  type KeyboardMetrics,
  type KeyboardStatic,
  type RNKeyboardAvoidingBehavior,
  type RNKeyboardAvoidingViewProps,
} from "./keyboard.ts";
export { createInputAccessoryView, type InputAccessoryViewProps } from "./input-accessory-view.ts";
export { Linking } from "./linking.ts";
export { withModalBackHandler } from "./modal.ts";
export {
  ANDROID_PERMISSIONS,
  type AndroidPermissions,
  type Permission,
  PermissionsAndroid,
  type PermissionsAndroidStatic,
  type PermissionStatus,
  type Rationale,
} from "./permissions-android.ts";
export {
  type DesktopOS,
  Platform,
  type PlatformConstants,
  type PlatformSelectSpec,
  type PlatformStatic,
  type ReactNativeVersion as PlatformReactNativeVersion,
} from "./platform.ts";
export { DynamicColorIOS, type DynamicColorIOSTuple, PlatformColor } from "./platform-color.ts";
export { withPressableRipple } from "./pressable.ts";
export { createRefreshControl, type RefreshControlProps } from "./refresh-control.ts";
export { createFlatList } from "./lists/flat-list.ts";
export { createSectionList, createVirtualizedSectionList } from "./lists/section-list.ts";
export { createVirtualizedList } from "./lists/virtualized.ts";
export type * from "./lists/types.ts";
export {
  createNativeSafeAreaProvider,
  createSafeAreaView,
  type InsetsChangeEvent,
  type NativeSafeAreaProviderProps,
  type SafeAreaFrame,
  type SafeAreaViewProps,
} from "./safe-area.ts";
export { withScrollSnap } from "./scroll-snap.ts";
export { withScrollViewProps } from "./scroll-view.ts";
export { StatusBar } from "./status-bar.ts";
export { withSwitchProps } from "./switch.ts";
export { withTextInputDefaults } from "./text-input.ts";
export { withTextProps } from "./text-fit.ts";
export { processStyleAttributes, withStyleSheetStatics } from "./style-attributes.ts";
export { ToastAndroid, type ToastAndroidStatic } from "./toast-android.ts";
export {
  createTouchableNativeFeedback,
  type RippleBackground,
  type TouchableNativeFeedbackComponent,
  type TouchableNativeFeedbackProps,
  type UsePressEvents,
} from "./touchable-native-feedback.ts";
export {
  DrawerLayoutAndroid,
  type DrawerLayoutAndroidProps,
  Settings,
  type SettingsStatic,
} from "./android-compat.ts";
export {
  createNativeEventEmitter,
  createNativeModules,
  dispatchViewManagerCommand,
  type EventEmitterBase,
  type EventEmitterClass,
  type NativeEmitterSubscription,
  nativeHostComponent,
  turboModule,
  type TurboModuleClient,
  withViewManagerCommands,
} from "./native-modules.ts";
