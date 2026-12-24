/-
  Formal specification of Denext's zero-copy binary IPC framing protocol (`DXBF` v1,
  `src/desktop/binary-channel.ts`) and desktop channel capability authorization guard:
  1. Wire-format header & body parser (`decodeBinaryFrameChecked`, `decodeBinaryFrameSpec`):
     - Requires 24-byte big-endian header, magic `0x44584246` (`"DXBF"`), protocol version `1`,
       valid frame type code (`DATA=1`, `ACK=2`, `END=3`, `ERROR=4`, `RPC_REQ=5`, `RPC_RES=6`),
       `metaLength ≤ 262144` (256 KiB), `payloadLength ≤ maxPayloadBytes`, and total byte length
       `≥ 24 + metaLength + payloadLength`.
     - Rejects every truncated, oversized, or malformed frame.
  2. Wire-format encoder & round-trip (`encodeBinaryFrameSpec`, `frame_round_trip`):
     - Validates `channelId ≤ 2^32 - 1`, `seq ≤ 2^32 - 1`, `flags ≤ 2^16 - 1`,
       `metaBytes.length ≤ 262144`, `payload.length ≤ 2^32 - 1`, and normalizes `FLAG_HAS_META`.
     - Proves `decodeBinaryFrameSpec maxPayload (encodeBinaryFrameRaw f) = some f` for every valid
       bounded frame `f`.
  3. Channel capability authorization guard (`authorizeChannelSendSpec`):
     - Fails closed for unknown channels, closed/aborted channels, cross-window spoofing,
       channel-id mismatch, ungranted/missing capabilities, zero send credits, and non-monotonic
       `DATA` sequence numbers.
-/

namespace DenextSecurity.BinaryChannel

def BINARY_FRAME_MAGIC : Nat := 0x44584246
def BINARY_FRAME_VERSION : Nat := 1
def BINARY_FRAME_HEADER_BYTES : Nat := 24
def FLAG_HAS_META : Nat := 1
def MAX_META_BYTES : Nat := 262144
def MAX_U16 : Nat := 65535
def MAX_U32 : Nat := 4294967295

inductive FrameType where
  | data
  | ack
  | endFrame
  | errorFrame
  | rpcReq
  | rpcRes
  deriving DecidableEq, Repr

def frameTypeToCode : FrameType → Nat
  | .data => 1
  | .ack => 2
  | .endFrame => 3
  | .errorFrame => 4
  | .rpcReq => 5
  | .rpcRes => 6

def codeToFrameType : Nat → Option FrameType
  | 1 => some .data
  | 2 => some .ack
  | 3 => some .endFrame
  | 4 => some .errorFrame
  | 5 => some .rpcReq
  | 6 => some .rpcRes
  | _ => none

structure RawBinaryFrame where
  version : Nat
  frameType : FrameType
  flags : Nat
  channelId : Nat
  seq : Nat
  metaBytes : List UInt8
  payload : List UInt8
  deriving DecidableEq, Repr

inductive FrameError where
  | truncatedHeader
  | invalidMagic
  | unsupportedVersion
  | unknownType
  | metaTooLarge
  | payloadTooLarge
  | truncatedFrame
  | outOfRangeChannelId
  | outOfRangeSeq
  | outOfRangeFlags
  deriving DecidableEq, Repr

def putU16BE (n : Nat) : List UInt8 :=
  [UInt8.ofNat (n / 256), UInt8.ofNat n]

def putU32BE (n : Nat) : List UInt8 :=
  [ UInt8.ofNat (n / 16777216)
  , UInt8.ofNat (n / 65536)
  , UInt8.ofNat (n / 256)
  , UInt8.ofNat n ]

def getU16BE (b0 b1 : UInt8) : Nat :=
  b0.toNat * 256 + b1.toNat

def getU32BE (b0 b1 b2 b3 : UInt8) : Nat :=
  b0.toNat * 16777216 + b1.toNat * 65536 + b2.toNat * 256 + b3.toNat

def normalizeFlags (rawFlags metaLen : Nat) : Nat :=
  if metaLen > 0 then
    if rawFlags % 2 == 1 then rawFlags else rawFlags + 1
  else
    if rawFlags % 2 == 1 then rawFlags - 1 else rawFlags

def isValidBoundedFrame (maxPayloadBytes : Nat) (f : RawBinaryFrame) : Prop :=
  f.version = BINARY_FRAME_VERSION ∧
  f.flags ≤ MAX_U16 ∧
  normalizeFlags f.flags f.metaBytes.length = f.flags ∧
  f.channelId ≤ MAX_U32 ∧
  f.seq ≤ MAX_U32 ∧
  f.metaBytes.length ≤ MAX_META_BYTES ∧
  f.payload.length ≤ maxPayloadBytes ∧
  f.payload.length ≤ MAX_U32

def encodeBinaryFrameRaw (f : RawBinaryFrame) : List UInt8 :=
  let effFlags := normalizeFlags f.flags f.metaBytes.length
  putU32BE BINARY_FRAME_MAGIC ++
  [UInt8.ofNat BINARY_FRAME_VERSION, UInt8.ofNat (frameTypeToCode f.frameType)] ++
  putU16BE effFlags ++
  putU32BE f.channelId ++
  putU32BE f.seq ++
  putU32BE f.metaBytes.length ++
  putU32BE f.payload.length ++
  f.metaBytes ++
  f.payload

def encodeBinaryFrameSpec (f : RawBinaryFrame) : Except FrameError (List UInt8) :=
  if f.channelId > MAX_U32 then
    .error .outOfRangeChannelId
  else if f.seq > MAX_U32 then
    .error .outOfRangeSeq
  else if f.flags > MAX_U16 then
    .error .outOfRangeFlags
  else if f.metaBytes.length > MAX_META_BYTES then
    .error .metaTooLarge
  else if f.payload.length > MAX_U32 then
    .error .payloadTooLarge
  else
    .ok (encodeBinaryFrameRaw f)

def decodeBinaryFrameChecked (maxPayloadBytes : Nat) (bytes : List UInt8) :
    Except FrameError RawBinaryFrame :=
  match bytes with
  | m0 :: m1 :: m2 :: m3 ::
    verB :: typeB ::
    fl0 :: fl1 ::
    ch0 :: ch1 :: ch2 :: ch3 ::
    sq0 :: sq1 :: sq2 :: sq3 ::
    ml0 :: ml1 :: ml2 :: ml3 ::
    pl0 :: pl1 :: pl2 :: pl3 :: rest =>
    let magic := getU32BE m0 m1 m2 m3
    if magic != BINARY_FRAME_MAGIC then
      .error .invalidMagic
    else
      let version := verB.toNat
      if version != BINARY_FRAME_VERSION then
        .error .unsupportedVersion
      else
        match codeToFrameType typeB.toNat with
        | none => .error .unknownType
        | some ft =>
          let flags := getU16BE fl0 fl1
          let channelId := getU32BE ch0 ch1 ch2 ch3
          let seq := getU32BE sq0 sq1 sq2 sq3
          let metaLen := getU32BE ml0 ml1 ml2 ml3
          if metaLen > MAX_META_BYTES then
            .error .metaTooLarge
          else
            let payloadLen := getU32BE pl0 pl1 pl2 pl3
            if payloadLen > maxPayloadBytes then
              .error .payloadTooLarge
            else if rest.length < metaLen + payloadLen then
              .error .truncatedFrame
            else
              let metaSlice := rest.take metaLen
              let payloadSlice := (rest.drop metaLen).take payloadLen
              .ok {
                version := version
                frameType := ft
                flags := flags
                channelId := channelId
                seq := seq
                metaBytes := metaSlice
                payload := payloadSlice
              }
  | _ => .error .truncatedHeader

def decodeBinaryFrameSpec (maxPayloadBytes : Nat) (bytes : List UInt8) :
    Option RawBinaryFrame :=
  (decodeBinaryFrameChecked maxPayloadBytes bytes).toOption

-- ============================================================================
-- Channel Capability Authorization & Send Guard
-- ============================================================================

structure ChannelCapabilityGrant where
  windowId : String
  capability : String
  deriving DecidableEq, Repr

structure ChannelEndpoint where
  channelId : Nat
  ownerWindow : String
  requiredCap : String
  isOpen : Bool
  isAborted : Bool
  sendCredits : Nat
  lastSeq : Nat
  deriving DecidableEq, Repr

structure ChannelSendRequest where
  callerWindow : String
  frame : RawBinaryFrame
  deriving DecidableEq, Repr

inductive SendAuthError where
  | invalidFrame (err : FrameError)
  | channelNotFound
  | channelAborted
  | channelClosed
  | invalidChannelId
  | windowMismatch
  | capabilityDenied
  | noCredits
  | nonMonotonicSeq
  deriving DecidableEq, Repr

def hasCapabilityGrant
    (grants : List ChannelCapabilityGrant) (windowId cap : String) : Bool :=
  !cap.isEmpty && grants.contains { windowId := windowId, capability := cap }

def validateOutboundFrame (maxPayloadBytes : Nat) (f : RawBinaryFrame) :
    Except FrameError Unit :=
  if f.version != BINARY_FRAME_VERSION then
    .error .unsupportedVersion
  else if f.channelId > MAX_U32 then
    .error .outOfRangeChannelId
  else if f.seq > MAX_U32 then
    .error .outOfRangeSeq
  else if f.flags > MAX_U16 then
    .error .outOfRangeFlags
  else if f.metaBytes.length > MAX_META_BYTES then
    .error .metaTooLarge
  else if f.payload.length > maxPayloadBytes || f.payload.length > MAX_U32 then
    .error .payloadTooLarge
  else
    .ok ()

def authorizeChannelSendSpec
    (grants : List ChannelCapabilityGrant)
    (endpoint : Option ChannelEndpoint)
    (maxPayloadBytes : Nat)
    (req : ChannelSendRequest) : Except SendAuthError ChannelEndpoint :=
  match validateOutboundFrame maxPayloadBytes req.frame with
  | .error e => .error (.invalidFrame e)
  | .ok () =>
    match endpoint with
    | none => .error .channelNotFound
    | some ep =>
      if ep.isAborted then
        .error .channelAborted
      else if !ep.isOpen then
        .error .channelClosed
      else if req.frame.channelId != ep.channelId then
        .error .invalidChannelId
      else if req.callerWindow != ep.ownerWindow then
        .error .windowMismatch
      else if !hasCapabilityGrant grants req.callerWindow ep.requiredCap then
        .error .capabilityDenied
      else
        match req.frame.frameType with
        | .data =>
          if ep.sendCredits == 0 then
            .error .noCredits
          else if req.frame.seq ≤ ep.lastSeq then
            .error .nonMonotonicSeq
          else
            .ok { ep with sendCredits := ep.sendCredits - 1, lastSeq := req.frame.seq }
        | .endFrame =>
          .ok { ep with isOpen := false }
        | .errorFrame =>
          .ok { ep with isOpen := false, isAborted := true }
        | .ack =>
          .ok { ep with sendCredits := ep.sendCredits + req.frame.seq }
        | .rpcReq => .ok ep
        | .rpcRes => .ok ep

-- ============================================================================
-- Arithmetic & Encoding Round-Trip Lemmas
-- ============================================================================

theorem getU16BE_bound (b0 b1 : UInt8) : getU16BE b0 b1 ≤ MAX_U16 := by
  have h0 : b0.toNat < 256 := b0.toNat_lt
  have h1 : b1.toNat < 256 := b1.toNat_lt
  unfold getU16BE MAX_U16
  omega

theorem getU32BE_bound (b0 b1 b2 b3 : UInt8) : getU32BE b0 b1 b2 b3 ≤ MAX_U32 := by
  have h0 : b0.toNat < 256 := b0.toNat_lt
  have h1 : b1.toNat < 256 := b1.toNat_lt
  have h2 : b2.toNat < 256 := b2.toNat_lt
  have h3 : b3.toNat < 256 := b3.toNat_lt
  unfold getU32BE MAX_U32
  omega

theorem getU16BE_putU16BE (n : Nat) (h : n ≤ MAX_U16) :
    getU16BE (UInt8.ofNat (n / 256)) (UInt8.ofNat n) = n := by
  unfold getU16BE MAX_U16 at *
  simp [UInt8.toNat_ofNat]
  omega

theorem getU32BE_putU32BE (n : Nat) (h : n ≤ MAX_U32) :
    getU32BE
      (UInt8.ofNat (n / 16777216))
      (UInt8.ofNat (n / 65536))
      (UInt8.ofNat (n / 256))
      (UInt8.ofNat n) = n := by
  unfold getU32BE MAX_U32 at *
  simp [UInt8.toNat_ofNat]
  omega

theorem codeToFrameType_frameTypeToCode (ft : FrameType) :
    codeToFrameType (frameTypeToCode ft) = some ft := by
  cases ft <;> rfl

theorem frameTypeToCode_lt_256 (ft : FrameType) : frameTypeToCode ft < 256 := by
  cases ft <;> decide

-- ============================================================================
-- Framing Parser / Validator Soundness & Round-Trip Theorems
-- ============================================================================

theorem truncated_header_rejected (maxPayload : Nat) (bytes : List UInt8)
    (h : bytes.length < BINARY_FRAME_HEADER_BYTES) :
    decodeBinaryFrameChecked maxPayload bytes = .error .truncatedHeader := by
  unfold decodeBinaryFrameChecked
  rcases bytes with _ | ⟨b0, _ | ⟨b1, _ | ⟨b2, _ | ⟨b3,
    _ | ⟨b4, _ | ⟨b5, _ | ⟨b6, _ | ⟨b7,
    _ | ⟨b8, _ | ⟨b9, _ | ⟨b10, _ | ⟨b11,
    _ | ⟨b12, _ | ⟨b13, _ | ⟨b14, _ | ⟨b15,
    _ | ⟨b16, _ | ⟨b17, _ | ⟨b18, _ | ⟨b19,
    _ | ⟨b20, _ | ⟨b21, _ | ⟨b22, _ | ⟨b23, rest⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩
  all_goals simp [BINARY_FRAME_HEADER_BYTES] at h ⊢
  omega

theorem invalid_magic_rejected (maxPayload : Nat)
    (m0 m1 m2 m3 verB typeB fl0 fl1 ch0 ch1 ch2 ch3 sq0 sq1 sq2 sq3
     ml0 ml1 ml2 ml3 pl0 pl1 pl2 pl3 : UInt8) (rest : List UInt8)
    (hMagic : getU32BE m0 m1 m2 m3 ≠ BINARY_FRAME_MAGIC) :
    decodeBinaryFrameChecked maxPayload
      (m0 :: m1 :: m2 :: m3 :: verB :: typeB :: fl0 :: fl1 ::
       ch0 :: ch1 :: ch2 :: ch3 :: sq0 :: sq1 :: sq2 :: sq3 ::
       ml0 :: ml1 :: ml2 :: ml3 :: pl0 :: pl1 :: pl2 :: pl3 :: rest) =
    .error .invalidMagic := by
  unfold decodeBinaryFrameChecked
  have hne : (getU32BE m0 m1 m2 m3 != BINARY_FRAME_MAGIC) = true := by simp [bne, hMagic]
  simp [hne]

theorem unsupported_version_rejected (maxPayload : Nat)
    (m0 m1 m2 m3 verB typeB fl0 fl1 ch0 ch1 ch2 ch3 sq0 sq1 sq2 sq3
     ml0 ml1 ml2 ml3 pl0 pl1 pl2 pl3 : UInt8) (rest : List UInt8)
    (hMagic : getU32BE m0 m1 m2 m3 = BINARY_FRAME_MAGIC)
    (hVer : verB.toNat ≠ BINARY_FRAME_VERSION) :
    decodeBinaryFrameChecked maxPayload
      (m0 :: m1 :: m2 :: m3 :: verB :: typeB :: fl0 :: fl1 ::
       ch0 :: ch1 :: ch2 :: ch3 :: sq0 :: sq1 :: sq2 :: sq3 ::
       ml0 :: ml1 :: ml2 :: ml3 :: pl0 :: pl1 :: pl2 :: pl3 :: rest) =
    .error .unsupportedVersion := by
  unfold decodeBinaryFrameChecked
  have hne : (verB.toNat != BINARY_FRAME_VERSION) = true := by simp [bne, hVer]
  simp [hMagic, hne]

theorem unknown_type_rejected (maxPayload : Nat)
    (m0 m1 m2 m3 verB typeB fl0 fl1 ch0 ch1 ch2 ch3 sq0 sq1 sq2 sq3
     ml0 ml1 ml2 ml3 pl0 pl1 pl2 pl3 : UInt8) (rest : List UInt8)
    (hMagic : getU32BE m0 m1 m2 m3 = BINARY_FRAME_MAGIC)
    (hVer : verB.toNat = BINARY_FRAME_VERSION)
    (hType : codeToFrameType typeB.toNat = none) :
    decodeBinaryFrameChecked maxPayload
      (m0 :: m1 :: m2 :: m3 :: verB :: typeB :: fl0 :: fl1 ::
       ch0 :: ch1 :: ch2 :: ch3 :: sq0 :: sq1 :: sq2 :: sq3 ::
       ml0 :: ml1 :: ml2 :: ml3 :: pl0 :: pl1 :: pl2 :: pl3 :: rest) =
    .error .unknownType := by
  unfold decodeBinaryFrameChecked
  simp [hMagic, hVer, hType]

theorem oversized_meta_rejected (maxPayload : Nat)
    (m0 m1 m2 m3 verB typeB fl0 fl1 ch0 ch1 ch2 ch3 sq0 sq1 sq2 sq3
     ml0 ml1 ml2 ml3 pl0 pl1 pl2 pl3 : UInt8) (rest : List UInt8)
    (ft : FrameType)
    (hMagic : getU32BE m0 m1 m2 m3 = BINARY_FRAME_MAGIC)
    (hVer : verB.toNat = BINARY_FRAME_VERSION)
    (hType : codeToFrameType typeB.toNat = some ft)
    (hMeta : getU32BE ml0 ml1 ml2 ml3 > MAX_META_BYTES) :
    decodeBinaryFrameChecked maxPayload
      (m0 :: m1 :: m2 :: m3 :: verB :: typeB :: fl0 :: fl1 ::
       ch0 :: ch1 :: ch2 :: ch3 :: sq0 :: sq1 :: sq2 :: sq3 ::
       ml0 :: ml1 :: ml2 :: ml3 :: pl0 :: pl1 :: pl2 :: pl3 :: rest) =
    .error .metaTooLarge := by
  unfold decodeBinaryFrameChecked
  simp [hMagic, hVer, hType, hMeta]

theorem oversized_payload_rejected (maxPayload : Nat)
    (m0 m1 m2 m3 verB typeB fl0 fl1 ch0 ch1 ch2 ch3 sq0 sq1 sq2 sq3
     ml0 ml1 ml2 ml3 pl0 pl1 pl2 pl3 : UInt8) (rest : List UInt8)
    (ft : FrameType)
    (hMagic : getU32BE m0 m1 m2 m3 = BINARY_FRAME_MAGIC)
    (hVer : verB.toNat = BINARY_FRAME_VERSION)
    (hType : codeToFrameType typeB.toNat = some ft)
    (hMeta : getU32BE ml0 ml1 ml2 ml3 ≤ MAX_META_BYTES)
    (hPayload : getU32BE pl0 pl1 pl2 pl3 > maxPayload) :
    decodeBinaryFrameChecked maxPayload
      (m0 :: m1 :: m2 :: m3 :: verB :: typeB :: fl0 :: fl1 ::
       ch0 :: ch1 :: ch2 :: ch3 :: sq0 :: sq1 :: sq2 :: sq3 ::
       ml0 :: ml1 :: ml2 :: ml3 :: pl0 :: pl1 :: pl2 :: pl3 :: rest) =
    .error .payloadTooLarge := by
  unfold decodeBinaryFrameChecked
  have hNotMeta : ¬(getU32BE ml0 ml1 ml2 ml3 > MAX_META_BYTES) := Nat.not_lt.mpr hMeta
  simp [hMagic, hVer, hType, hNotMeta, hPayload]

theorem truncated_body_rejected (maxPayload : Nat)
    (m0 m1 m2 m3 verB typeB fl0 fl1 ch0 ch1 ch2 ch3 sq0 sq1 sq2 sq3
     ml0 ml1 ml2 ml3 pl0 pl1 pl2 pl3 : UInt8) (rest : List UInt8)
    (ft : FrameType)
    (hMagic : getU32BE m0 m1 m2 m3 = BINARY_FRAME_MAGIC)
    (hVer : verB.toNat = BINARY_FRAME_VERSION)
    (hType : codeToFrameType typeB.toNat = some ft)
    (hMeta : getU32BE ml0 ml1 ml2 ml3 ≤ MAX_META_BYTES)
    (hPayload : getU32BE pl0 pl1 pl2 pl3 ≤ maxPayload)
    (hTrunc : rest.length < getU32BE ml0 ml1 ml2 ml3 + getU32BE pl0 pl1 pl2 pl3) :
    decodeBinaryFrameChecked maxPayload
      (m0 :: m1 :: m2 :: m3 :: verB :: typeB :: fl0 :: fl1 ::
       ch0 :: ch1 :: ch2 :: ch3 :: sq0 :: sq1 :: sq2 :: sq3 ::
       ml0 :: ml1 :: ml2 :: ml3 :: pl0 :: pl1 :: pl2 :: pl3 :: rest) =
    .error .truncatedFrame := by
  unfold decodeBinaryFrameChecked
  have hNotMeta : ¬(getU32BE ml0 ml1 ml2 ml3 > MAX_META_BYTES) := Nat.not_lt.mpr hMeta
  have hNotPay : ¬(getU32BE pl0 pl1 pl2 pl3 > maxPayload) := Nat.not_lt.mpr hPayload
  simp [hMagic, hVer, hType, hNotMeta, hNotPay, hTrunc]

theorem decoded_frame_respects_bounds (maxPayload : Nat) (bytes : List UInt8)
    (f : RawBinaryFrame)
    (hOk : decodeBinaryFrameChecked maxPayload bytes = .ok f) :
    f.version = BINARY_FRAME_VERSION ∧
    f.flags ≤ MAX_U16 ∧
    f.channelId ≤ MAX_U32 ∧
    f.seq ≤ MAX_U32 ∧
    f.metaBytes.length ≤ MAX_META_BYTES ∧
    f.payload.length ≤ maxPayload ∧
    f.payload.length ≤ MAX_U32 ∧
    BINARY_FRAME_HEADER_BYTES + f.metaBytes.length + f.payload.length ≤ bytes.length := by
  unfold decodeBinaryFrameChecked at hOk
  rcases bytes with _ | ⟨m0, _ | ⟨m1, _ | ⟨m2, _ | ⟨m3,
    _ | ⟨verB, _ | ⟨typeB, _ | ⟨fl0, _ | ⟨fl1,
    _ | ⟨ch0, _ | ⟨ch1, _ | ⟨ch2, _ | ⟨ch3,
    _ | ⟨sq0, _ | ⟨sq1, _ | ⟨sq2, _ | ⟨sq3,
    _ | ⟨ml0, _ | ⟨ml1, _ | ⟨ml2, _ | ⟨ml3,
    _ | ⟨pl0, _ | ⟨pl1, _ | ⟨pl2, _ | ⟨pl3, rest⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩⟩
  all_goals try exact Except.noConfusion hOk
  by_cases hM : (getU32BE m0 m1 m2 m3 != BINARY_FRAME_MAGIC) = true
  · simp [hM] at hOk
  · simp only [hM, ↓reduceIte] at hOk
    by_cases hV : (verB.toNat != BINARY_FRAME_VERSION) = true
    · simp [hV] at hOk
    · simp only [hV, ↓reduceIte] at hOk
      cases hT : codeToFrameType typeB.toNat with
      | none => simp [hT] at hOk
      | some ft =>
        simp only [hT] at hOk
        by_cases hML : getU32BE ml0 ml1 ml2 ml3 > MAX_META_BYTES
        · simp [hML] at hOk
        · simp only [hML, ↓reduceIte] at hOk
          by_cases hPL : getU32BE pl0 pl1 pl2 pl3 > maxPayload
          · simp [hPL] at hOk
          · simp only [hPL, ↓reduceIte] at hOk
            by_cases hTr : rest.length < getU32BE ml0 ml1 ml2 ml3 + getU32BE pl0 pl1 pl2 pl3
            · simp [hTr] at hOk
            · simp only [hTr, ↓reduceIte] at hOk
              injection hOk with hEq
              subst hEq
              have hVerEq : verB.toNat = BINARY_FRAME_VERSION := by simp [bne] at hV; exact hV
              have hMetaLe : getU32BE ml0 ml1 ml2 ml3 ≤ MAX_META_BYTES := Nat.le_of_not_lt hML
              have hPayLe : getU32BE pl0 pl1 pl2 pl3 ≤ maxPayload := Nat.le_of_not_lt hPL
              have hRestGe : getU32BE ml0 ml1 ml2 ml3 + getU32BE pl0 pl1 pl2 pl3 ≤ rest.length :=
                Nat.le_of_not_lt hTr
              have hMetaLen : (rest.take (getU32BE ml0 ml1 ml2 ml3)).length =
                  getU32BE ml0 ml1 ml2 ml3 := by
                rw [List.length_take]; omega
              have hPayLen : ((rest.drop (getU32BE ml0 ml1 ml2 ml3)).take
                  (getU32BE pl0 pl1 pl2 pl3)).length = getU32BE pl0 pl1 pl2 pl3 := by
                rw [List.length_take, List.length_drop]; omega
              refine ⟨hVerEq, getU16BE_bound fl0 fl1, getU32BE_bound ch0 ch1 ch2 ch3,
                getU32BE_bound sq0 sq1 sq2 sq3, ?_, ?_, ?_, ?_⟩
              · change (rest.take (getU32BE ml0 ml1 ml2 ml3)).length ≤ MAX_META_BYTES
                rw [hMetaLen]; exact hMetaLe
              · change ((rest.drop (getU32BE ml0 ml1 ml2 ml3)).take (getU32BE pl0 pl1 pl2 pl3)).length ≤ maxPayload
                rw [hPayLen]; exact hPayLe
              · change ((rest.drop (getU32BE ml0 ml1 ml2 ml3)).take (getU32BE pl0 pl1 pl2 pl3)).length ≤ MAX_U32
                rw [hPayLen]; exact getU32BE_bound pl0 pl1 pl2 pl3
              · simp only [BINARY_FRAME_HEADER_BYTES, List.length_cons, hMetaLen, hPayLen]
                omega

theorem frame_round_trip (maxPayload : Nat) (f : RawBinaryFrame)
    (hValid : isValidBoundedFrame maxPayload f) :
    decodeBinaryFrameSpec maxPayload (encodeBinaryFrameRaw f) = some f := by
  rcases hValid with ⟨hVer, hFlags, hNorm, hChan, hSeq, hMeta, hPayMax, hPayU32⟩
  unfold decodeBinaryFrameSpec decodeBinaryFrameChecked encodeBinaryFrameRaw
  unfold putU32BE putU16BE
  simp only [List.cons_append, List.nil_append, hNorm]
  have hMagic : getU32BE
      (UInt8.ofNat (BINARY_FRAME_MAGIC / 16777216))
      (UInt8.ofNat (BINARY_FRAME_MAGIC / 65536))
      (UInt8.ofNat (BINARY_FRAME_MAGIC / 256))
      (UInt8.ofNat BINARY_FRAME_MAGIC) = BINARY_FRAME_MAGIC := by decide
  have hVerByte : (UInt8.ofNat BINARY_FRAME_VERSION).toNat = BINARY_FRAME_VERSION := by decide
  have hTypeByte : (UInt8.ofNat (frameTypeToCode f.frameType)).toNat =
      frameTypeToCode f.frameType := by
    have hlt := frameTypeToCode_lt_256 f.frameType
    simp [UInt8.toNat_ofNat, Nat.mod_eq_of_lt hlt]
  have hFl : getU16BE (UInt8.ofNat (f.flags / 256)) (UInt8.ofNat f.flags) = f.flags :=
    getU16BE_putU16BE f.flags hFlags
  have hCh : getU32BE
      (UInt8.ofNat (f.channelId / 16777216)) (UInt8.ofNat (f.channelId / 65536))
      (UInt8.ofNat (f.channelId / 256)) (UInt8.ofNat f.channelId) = f.channelId :=
    getU32BE_putU32BE f.channelId hChan
  have hSq : getU32BE
      (UInt8.ofNat (f.seq / 16777216)) (UInt8.ofNat (f.seq / 65536))
      (UInt8.ofNat (f.seq / 256)) (UInt8.ofNat f.seq) = f.seq :=
    getU32BE_putU32BE f.seq hSeq
  have hMetaU32 : f.metaBytes.length ≤ MAX_U32 := by
    unfold MAX_META_BYTES MAX_U32 at *; omega
  have hMl : getU32BE
      (UInt8.ofNat (f.metaBytes.length / 16777216)) (UInt8.ofNat (f.metaBytes.length / 65536))
      (UInt8.ofNat (f.metaBytes.length / 256)) (UInt8.ofNat f.metaBytes.length) =
      f.metaBytes.length :=
    getU32BE_putU32BE f.metaBytes.length hMetaU32
  have hPl : getU32BE
      (UInt8.ofNat (f.payload.length / 16777216)) (UInt8.ofNat (f.payload.length / 65536))
      (UInt8.ofNat (f.payload.length / 256)) (UInt8.ofNat f.payload.length) =
      f.payload.length :=
    getU32BE_putU32BE f.payload.length hPayU32
  have hNotMeta : ¬(f.metaBytes.length > MAX_META_BYTES) := Nat.not_lt.mpr hMeta
  have hNotPay : ¬(f.payload.length > maxPayload) := Nat.not_lt.mpr hPayMax
  have hNotTrunc : ¬((f.metaBytes ++ f.payload).length < f.metaBytes.length + f.payload.length) := by
    rw [List.length_append]; omega
  simp only [hMagic, bne_self_eq_false, Bool.false_eq_true, ↓reduceIte,
    hVerByte, hTypeByte, codeToFrameType_frameTypeToCode,
    hFl, hCh, hSq, hMl, hPl, hNotMeta, hNotPay, hNotTrunc,
    List.take_left, List.drop_left, List.take_length, Except.toOption]
  cases f with
  | mk version frameType flags channelId seq metaBytes payload =>
    simp at hVer
    subst hVer
    rfl

theorem encode_decode_round_trip (maxPayload : Nat) (f : RawBinaryFrame) (wire : List UInt8)
    (hValid : isValidBoundedFrame maxPayload f)
    (hEnc : encodeBinaryFrameSpec f = .ok wire) :
    decodeBinaryFrameSpec maxPayload wire = some f := by
  unfold encodeBinaryFrameSpec at hEnc
  rcases hValid with ⟨hVer, hFlags, hNorm, hChan, hSeq, hMeta, hPayMax, hPayU32⟩
  have h1 : ¬(f.channelId > MAX_U32) := Nat.not_lt.mpr hChan
  have h2 : ¬(f.seq > MAX_U32) := Nat.not_lt.mpr hSeq
  have h3 : ¬(f.flags > MAX_U16) := Nat.not_lt.mpr hFlags
  have h4 : ¬(f.metaBytes.length > MAX_META_BYTES) := Nat.not_lt.mpr hMeta
  have h5 : ¬(f.payload.length > MAX_U32) := Nat.not_lt.mpr hPayU32
  simp [h1, h2, h3, h4, h5] at hEnc
  subst hEnc
  exact frame_round_trip maxPayload f ⟨hVer, hFlags, hNorm, hChan, hSeq, hMeta, hPayMax, hPayU32⟩

-- ============================================================================
-- Channel Capability Authorization Fail-Closed Theorems
-- ============================================================================

theorem ungranted_capability_always_rejected
    (grants : List ChannelCapabilityGrant) (ep : ChannelEndpoint)
    (maxPayload : Nat) (req : ChannelSendRequest)
    (hNoGrant : hasCapabilityGrant grants req.callerWindow ep.requiredCap = false) :
    ∀ ep', authorizeChannelSendSpec grants (some ep) maxPayload req ≠ .ok ep' := by
  intro ep' hOk
  unfold authorizeChannelSendSpec at hOk
  cases hv : validateOutboundFrame maxPayload req.frame with
  | error e => simp [hv] at hOk
  | ok u =>
    cases u
    simp only [hv] at hOk
    cases hAb : ep.isAborted with
    | true => simp [hAb] at hOk
    | false =>
      simp only [hAb, Bool.false_eq_true, ↓reduceIte] at hOk
      cases hOp : ep.isOpen with
      | false => simp [hOp] at hOk
      | true =>
        simp only [hOp, Bool.not_true, Bool.false_eq_true, ↓reduceIte] at hOk
        by_cases hCh : (req.frame.channelId != ep.channelId) = true
        · simp [hCh] at hOk
        · simp only [hCh, ↓reduceIte] at hOk
          by_cases hWin : (req.callerWindow != ep.ownerWindow) = true
          · simp [hWin] at hOk
          · simp [hWin, hNoGrant] at hOk

theorem empty_grants_always_rejected
    (ep : ChannelEndpoint) (maxPayload : Nat) (req : ChannelSendRequest) :
    ∀ ep', authorizeChannelSendSpec [] (some ep) maxPayload req ≠ .ok ep' := by
  apply ungranted_capability_always_rejected
  simp [hasCapabilityGrant]

theorem unknown_channel_always_rejected
    (grants : List ChannelCapabilityGrant) (maxPayload : Nat) (req : ChannelSendRequest) :
    ∀ ep', authorizeChannelSendSpec grants none maxPayload req ≠ .ok ep' := by
  intro ep' hOk
  unfold authorizeChannelSendSpec at hOk
  cases hv : validateOutboundFrame maxPayload req.frame with
  | error e => simp [hv] at hOk
  | ok u => cases u; simp [hv] at hOk

theorem closed_channel_always_rejected
    (grants : List ChannelCapabilityGrant) (ep : ChannelEndpoint)
    (maxPayload : Nat) (req : ChannelSendRequest)
    (hClosed : ep.isOpen = false) :
    ∀ ep', authorizeChannelSendSpec grants (some ep) maxPayload req ≠ .ok ep' := by
  intro ep' hOk
  unfold authorizeChannelSendSpec at hOk
  cases hv : validateOutboundFrame maxPayload req.frame with
  | error e => simp [hv] at hOk
  | ok u =>
    cases u
    cases hAb : ep.isAborted <;> simp [hv, hAb, hClosed] at hOk

theorem aborted_channel_always_rejected
    (grants : List ChannelCapabilityGrant) (ep : ChannelEndpoint)
    (maxPayload : Nat) (req : ChannelSendRequest)
    (hAborted : ep.isAborted = true) :
    ∀ ep', authorizeChannelSendSpec grants (some ep) maxPayload req ≠ .ok ep' := by
  intro ep' hOk
  unfold authorizeChannelSendSpec at hOk
  cases hv : validateOutboundFrame maxPayload req.frame with
  | error e => simp [hv] at hOk
  | ok u => cases u; simp [hv, hAborted] at hOk

theorem cross_window_spoof_rejected
    (grants : List ChannelCapabilityGrant) (ep : ChannelEndpoint)
    (maxPayload : Nat) (req : ChannelSendRequest)
    (hDiff : req.callerWindow ≠ ep.ownerWindow) :
    ∀ ep', authorizeChannelSendSpec grants (some ep) maxPayload req ≠ .ok ep' := by
  intro ep' hOk
  unfold authorizeChannelSendSpec at hOk
  have hWin : (req.callerWindow != ep.ownerWindow) = true := by simp [bne, hDiff]
  cases hv : validateOutboundFrame maxPayload req.frame with
  | error e => simp [hv] at hOk
  | ok u =>
    cases u
    simp only [hv] at hOk
    cases hAb : ep.isAborted with
    | true => simp [hAb] at hOk
    | false =>
      simp only [hAb, Bool.false_eq_true, ↓reduceIte] at hOk
      cases hOp : ep.isOpen with
      | false => simp [hOp] at hOk
      | true =>
        simp only [hOp, Bool.not_true, Bool.false_eq_true, ↓reduceIte] at hOk
        by_cases hCh : (req.frame.channelId != ep.channelId) = true
        · simp [hCh] at hOk
        · simp [hCh, hWin] at hOk

theorem channel_id_mismatch_rejected
    (grants : List ChannelCapabilityGrant) (ep : ChannelEndpoint)
    (maxPayload : Nat) (req : ChannelSendRequest)
    (hDiff : req.frame.channelId ≠ ep.channelId) :
    ∀ ep', authorizeChannelSendSpec grants (some ep) maxPayload req ≠ .ok ep' := by
  intro ep' hOk
  unfold authorizeChannelSendSpec at hOk
  have hCh : (req.frame.channelId != ep.channelId) = true := by simp [bne, hDiff]
  cases hv : validateOutboundFrame maxPayload req.frame with
  | error e => simp [hv] at hOk
  | ok u =>
    cases u
    simp only [hv] at hOk
    cases hAb : ep.isAborted with
    | true => simp [hAb] at hOk
    | false =>
      simp only [hAb, Bool.false_eq_true, ↓reduceIte] at hOk
      cases hOp : ep.isOpen with
      | false => simp [hOp] at hOk
      | true => simp [hOp, hCh] at hOk

theorem data_send_zero_credits_rejected
    (grants : List ChannelCapabilityGrant) (ep : ChannelEndpoint)
    (maxPayload : Nat) (req : ChannelSendRequest)
    (hData : req.frame.frameType = .data)
    (hZero : ep.sendCredits = 0) :
    ∀ ep', authorizeChannelSendSpec grants (some ep) maxPayload req ≠ .ok ep' := by
  intro ep' hOk
  unfold authorizeChannelSendSpec at hOk
  cases hv : validateOutboundFrame maxPayload req.frame with
  | error e => simp [hv] at hOk
  | ok u =>
    cases u
    simp only [hv] at hOk
    cases hAb : ep.isAborted with
    | true => simp [hAb] at hOk
    | false =>
      simp only [hAb, Bool.false_eq_true, ↓reduceIte] at hOk
      cases hOp : ep.isOpen with
      | false => simp [hOp] at hOk
      | true =>
        simp only [hOp, Bool.not_true, Bool.false_eq_true, ↓reduceIte] at hOk
        by_cases hCh : (req.frame.channelId != ep.channelId) = true
        · simp [hCh] at hOk
        · simp only [hCh, ↓reduceIte] at hOk
          by_cases hWin : (req.callerWindow != ep.ownerWindow) = true
          · simp [hWin] at hOk
          · simp only [hWin, ↓reduceIte] at hOk
            cases hGr : hasCapabilityGrant grants req.callerWindow ep.requiredCap with
            | false => simp [hGr] at hOk
            | true => simp [hGr, hData, hZero] at hOk

theorem data_send_non_monotonic_seq_rejected
    (grants : List ChannelCapabilityGrant) (ep : ChannelEndpoint)
    (maxPayload : Nat) (req : ChannelSendRequest)
    (hData : req.frame.frameType = .data)
    (hSeq : req.frame.seq ≤ ep.lastSeq) :
    ∀ ep', authorizeChannelSendSpec grants (some ep) maxPayload req ≠ .ok ep' := by
  intro ep' hOk
  unfold authorizeChannelSendSpec at hOk
  cases hv : validateOutboundFrame maxPayload req.frame with
  | error e => simp [hv] at hOk
  | ok u =>
    cases u
    simp only [hv] at hOk
    cases hAb : ep.isAborted with
    | true => simp [hAb] at hOk
    | false =>
      simp only [hAb, Bool.false_eq_true, ↓reduceIte] at hOk
      cases hOp : ep.isOpen with
      | false => simp [hOp] at hOk
      | true =>
        simp only [hOp, Bool.not_true, Bool.false_eq_true, ↓reduceIte] at hOk
        by_cases hCh : (req.frame.channelId != ep.channelId) = true
        · simp [hCh] at hOk
        · simp only [hCh, ↓reduceIte] at hOk
          by_cases hWin : (req.callerWindow != ep.ownerWindow) = true
          · simp [hWin] at hOk
          · simp only [hWin, ↓reduceIte] at hOk
            cases hGr : hasCapabilityGrant grants req.callerWindow ep.requiredCap with
            | false => simp [hGr] at hOk
            | true =>
              simp only [hGr, Bool.not_true, Bool.false_eq_true, ↓reduceIte, hData] at hOk
              by_cases hCr : (ep.sendCredits == 0) = true
              · simp [hCr] at hOk
              · simp [hCr, hSeq] at hOk

theorem authorized_send_implies_grant_and_open
    (grants : List ChannelCapabilityGrant) (endpoint : Option ChannelEndpoint)
    (maxPayload : Nat) (req : ChannelSendRequest) (ep' : ChannelEndpoint)
    (hOk : authorizeChannelSendSpec grants endpoint maxPayload req = .ok ep') :
    ∃ ep,
      endpoint = some ep ∧
      ep.isOpen = true ∧
      ep.isAborted = false ∧
      req.callerWindow = ep.ownerWindow ∧
      req.frame.channelId = ep.channelId ∧
      hasCapabilityGrant grants req.callerWindow ep.requiredCap = true := by
  unfold authorizeChannelSendSpec at hOk
  cases hv : validateOutboundFrame maxPayload req.frame with
  | error e => simp [hv] at hOk
  | ok u =>
    cases u
    simp only [hv] at hOk
    cases endpoint with
    | none => simp at hOk
    | some ep =>
      cases hAb : ep.isAborted with
      | true => simp [hAb] at hOk
      | false =>
        simp only [hAb, Bool.false_eq_true, ↓reduceIte] at hOk
        cases hOp : ep.isOpen with
        | false => simp [hOp] at hOk
        | true =>
          simp only [hOp, Bool.not_true, Bool.false_eq_true, ↓reduceIte] at hOk
          by_cases hCh : (req.frame.channelId != ep.channelId) = true
          · simp [hCh] at hOk
          · simp only [hCh, ↓reduceIte] at hOk
            by_cases hWin : (req.callerWindow != ep.ownerWindow) = true
            · simp [hWin] at hOk
            · simp only [hWin, ↓reduceIte] at hOk
              cases hGr : hasCapabilityGrant grants req.callerWindow ep.requiredCap with
              | false => simp [hGr] at hOk
              | true =>
                have hChEq : req.frame.channelId = ep.channelId := by simp [bne] at hCh; exact hCh
                have hWinEq : req.callerWindow = ep.ownerWindow := by simp [bne] at hWin; exact hWin
                exact ⟨ep, rfl, hOp, hAb, hWinEq, hChEq, hGr⟩

-- @denext.export name="decodeBinaryFrameSpec" input=json output=json inputType="{ maxPayloadBytes: number; bytes: number[] }" outputType="RawBinaryFrame | null" description="Formally verified DXBF zero-copy binary IPC frame parser and validator"
@[export denext_decode_binary_frame_spec]
def exportDecodeBinaryFrame (maxPayloadBytes : Nat) (bytes : List UInt8) :
    Option RawBinaryFrame :=
  decodeBinaryFrameSpec maxPayloadBytes bytes

-- @denext.export name="authorizeChannelSendSpec" input=json output=json inputType="{ grants: ChannelCapabilityGrant[]; endpoint?: ChannelEndpoint; maxPayloadBytes: number; request: ChannelSendRequest }" outputType="{ ok: boolean; endpoint?: ChannelEndpoint; error?: string }" description="Formally verified fail-closed desktop binary channel capability authorization guard"
@[export denext_authorize_channel_send_spec]
def exportAuthorizeChannelSend
    (grants : List ChannelCapabilityGrant)
    (endpoint : Option ChannelEndpoint)
    (maxPayloadBytes : Nat)
    (req : ChannelSendRequest) : Except SendAuthError ChannelEndpoint :=
  authorizeChannelSendSpec grants endpoint maxPayloadBytes req

end DenextSecurity.BinaryChannel
