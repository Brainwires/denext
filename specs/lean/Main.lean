import Lean.Data.Json
import DenextSecurity

open Lean (Json ToJson FromJson toJson fromJson?)
open DenextSecurity.ResponseHeaders
open DenextSecurity.OriginGuard
open DenextSecurity.BundleBoundary
open DenextSecurity.SafeExtract
open DenextSecurity.ServerActionCsrf
open DenextSecurity.RoutePrecedence
open DenextSecurity.RateLimitWindow
open DenextSecurity.DeltaUpdater
open DenextSecurity.BinaryChannel

private def getOptStr (j : Json) (k : String) : Option String :=
  match j.getObjVal? k with
  | .ok Json.null => none
  | .ok v => v.getStr?.toOption
  | .error _ => none

private def getStr (j : Json) (k : String) : Except String String :=
  match j.getObjVal? k with
  | .ok v => v.getStr?
  | .error e => .error e

private def getBool (j : Json) (k : String) : Except String Bool :=
  match j.getObjVal? k with
  | .ok v => v.getBool?
  | .error e => .error e

private def getNat (j : Json) (k : String) : Except String Nat :=
  match j.getObjVal? k with
  | .ok v => v.getNat?
  | .error e => .error e

private def getStrList (j : Json) (k : String) : Except String (List String) := do
  match j.getObjVal? k with
  | .error _ => return []
  | .ok Json.null => return []
  | .ok v =>
    let arr ← v.getArr?
    arr.toList.mapM (fun el => el.getStr?)

private def getNatList (j : Json) (k : String) : Except String (List Nat) := do
  match j.getObjVal? k with
  | .error _ => return []
  | .ok Json.null => return []
  | .ok v =>
    let arr ← v.getArr?
    arr.toList.mapM (fun el => el.getNat?)

private def getByteList (j : Json) (k : String) : Except String (List UInt8) := do
  let ns ← getNatList j k
  return ns.map UInt8.ofNat

private def getOptByteList (j : Json) (k : String) : Except String (Option (List UInt8)) := do
  match j.getObjVal? k with
  | .error _ => return none
  | .ok Json.null => return none
  | .ok v =>
    let arr ← v.getArr?
    let ns ← arr.toList.mapM (fun el => el.getNat?)
    return some (ns.map UInt8.ofNat)

private def getOptNat (j : Json) (k : String) (fallback : Nat) : Except String Nat := do
  match j.getObjVal? k with
  | .error _ => return fallback
  | .ok Json.null => return fallback
  | .ok v => v.getNat?

private def bytesToJson (bs : List UInt8) : Json :=
  Json.arr (bs.toArray.map (fun b => toJson b.toNat))

-- Pure FIPS 180-4 SHA-256 over `List UInt8` for live differential testing of `DeltaUpdater`.
private def sha256K : Array UInt32 := #[
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]

private def rotr32 (x : UInt32) (n : UInt32) : UInt32 :=
  (x >>> n) ||| (x <<< (32 - n))

private def u32ToBytesBE (x : UInt32) : List UInt8 :=
  [ UInt8.ofNat ((x >>> 24) &&& 0xff).toNat
  , UInt8.ofNat ((x >>> 16) &&& 0xff).toNat
  , UInt8.ofNat ((x >>> 8) &&& 0xff).toNat
  , UInt8.ofNat (x &&& 0xff).toNat ]

private def u64ToBytesBE (n : Nat) : List UInt8 :=
  [ UInt8.ofNat (n / 72057594037927936)
  , UInt8.ofNat (n / 281474976710656)
  , UInt8.ofNat (n / 1099511627776)
  , UInt8.ofNat (n / 4294967296)
  , UInt8.ofNat (n / 16777216)
  , UInt8.ofNat (n / 65536)
  , UInt8.ofNat (n / 256)
  , UInt8.ofNat n ]

private def sha256Bytes (msg : List UInt8) : List UInt8 := Id.run do
  let bitLen := msg.length * 8
  let rem := (msg.length + 1) % 64
  let padZeros := if rem ≤ 56 then 56 - rem else 120 - rem
  let padded := (msg ++ [0x80] ++ List.replicate padZeros (0 : UInt8) ++ u64ToBytesBE bitLen).toArray
  let mut h0 : UInt32 := 0x6a09e667
  let mut h1 : UInt32 := 0xbb67ae85
  let mut h2 : UInt32 := 0x3c6ef372
  let mut h3 : UInt32 := 0xa54ff53a
  let mut h4 : UInt32 := 0x510e527f
  let mut h5 : UInt32 := 0x9b05688c
  let mut h6 : UInt32 := 0x1f83d9ab
  let mut h7 : UInt32 := 0x5be0cd19
  let numBlocks := padded.size / 64
  for blk in [0:numBlocks] do
    let base := blk * 64
    let mut w : Array UInt32 := Array.replicate 64 0
    for i in [0:16] do
      let b0 : UInt32 := (padded[base + i * 4]!).toUInt32
      let b1 : UInt32 := (padded[base + i * 4 + 1]!).toUInt32
      let b2 : UInt32 := (padded[base + i * 4 + 2]!).toUInt32
      let b3 : UInt32 := (padded[base + i * 4 + 3]!).toUInt32
      w := w.set! i ((b0 <<< (24 : UInt32)) ||| (b1 <<< (16 : UInt32)) ||| (b2 <<< (8 : UInt32)) ||| b3)
    for i in [16:64] do
      let w15 := w[i - 15]!
      let w2 := w[i - 2]!
      let s0 := (rotr32 w15 7) ^^^ (rotr32 w15 18) ^^^ (w15 >>> 3)
      let s1 := (rotr32 w2 17) ^^^ (rotr32 w2 19) ^^^ (w2 >>> 10)
      w := w.set! i (w[i - 16]! + s0 + w[i - 7]! + s1)
    let mut a := h0
    let mut b := h1
    let mut c := h2
    let mut d := h3
    let mut e := h4
    let mut f := h5
    let mut g := h6
    let mut hh := h7
    for i in [0:64] do
      let s1 := (rotr32 e 6) ^^^ (rotr32 e 11) ^^^ (rotr32 e 25)
      let ch := (e &&& f) ^^^ ((~~~e) &&& g)
      let temp1 := hh + s1 + ch + sha256K[i]! + w[i]!
      let s0 := (rotr32 a 2) ^^^ (rotr32 a 13) ^^^ (rotr32 a 22)
      let maj := (a &&& b) ^^^ (a &&& c) ^^^ (b &&& c)
      let temp2 := s0 + maj
      hh := g
      g := f
      f := e
      e := d + temp1
      d := c
      c := b
      b := a
      a := temp1 + temp2
    h0 := h0 + a
    h1 := h1 + b
    h2 := h2 + c
    h3 := h3 + d
    h4 := h4 + e
    h5 := h5 + f
    h6 := h6 + g
    h7 := h7 + hh
  return u32ToBytesBE h0 ++ u32ToBytesBE h1 ++ u32ToBytesBE h2 ++ u32ToBytesBE h3 ++
    u32ToBytesBE h4 ++ u32ToBytesBE h5 ++ u32ToBytesBE h6 ++ u32ToBytesBE h7

private def parseSegmentKind (s : String) : Except String SegmentKind :=
  match s with
  | "static" => .ok .static
  | "dynamic" => .ok .dynamic
  | "catchAll" => .ok .catchAll
  | "optionalCatchAll" => .ok .optionalCatchAll
  | other => .error s!"unknown segment kind: {other}"

private def parseRole (s : String) : Except String ModuleRole :=
  match s with
  | "serverOnly" => .ok .serverOnly
  | "shared" => .ok .shared
  | "client" => .ok .client
  | other => .error s!"unknown module role: {other}"

private def handleCloneForwardHeaders (input : Json) : Except String Json := do
  let fromFetch ← getBool input "fromFetch"
  let decodesDeflate ← getBool input "decodesDeflate"
  let hdrArr ← (← input.getObjVal? "headers").getArr?
  let hdrs ← hdrArr.toList.mapM (fun el => do
    let pair ← el.getArr?
    if h : pair.size = 2 then
      let n ← pair[0].getStr?
      let v ← pair[1].getStr?
      return ({ name := n, value := v } : Header)
    else
      throw "header pair must have length 2")
  let out := cloneForwardHeadersSpec hdrs fromFetch decodesDeflate
  return Json.arr (out.toArray.map (fun h => Json.arr #[toJson h.name, toJson h.value]))

private def handleUiOriginAllowed (input : Json) : Except String Json := do
  let req : OriginRequest := {
    hostAllowed := ← getBool input "hostAllowed"
    method := ← getStr input "method"
    requestHost := ← getStr input "requestHost"
    origin := getOptStr input "origin"
    originHost := getOptStr input "originHost"
    secFetchSite := getOptStr input "secFetchSite"
  }
  return toJson (uiOriginAllowedSpec req)

private def handleBundleBoundaryValid (input : Json) : Except String Json := do
  let inClient ← getNatList input "inClient"
  let rolesArr ← (← input.getObjVal? "roles").getArr?
  let roles ← rolesArr.toList.mapM (fun el => do
    let s ← el.getStr?
    parseRole s)
  let edgesArr ← (← input.getObjVal? "edges").getArr?
  let edges ← edgesArr.toList.mapM (fun el => do
    let pair ← el.getArr?
    if h : pair.size = 2 then
      let u ← pair[0].getNat?
      let v ← pair[1].getNat?
      return ({ fromId := u, toId := v } : Edge)
    else
      throw "edge must have length 2")
  let roleOf (id : Nat) : ModuleRole :=
    match roles[id]? with
    | some r => r
    | none => .shared
  let inClientFn (id : Nat) : Bool := inClient.contains id
  return toJson (bundleBoundaryValid inClientFn roleOf edges)

private def handleSafeEntryPath (input : Json) : Except String Json := do
  let raw ← getStr input "raw"
  match safeEntryPathSpec raw with
  | none => return Json.null
  | some p => return toJson p

private def handleSymlinkStaysInside (input : Json) : Except String Json := do
  let linkPath ← getStr input "linkPath"
  let target ← getStr input "target"
  return toJson (symlinkStaysInsideSpec linkPath target)

private def handleVerifyOrigin (input : Json) : Except String Json := do
  let req : ActionOriginRequest := {
    host := getOptStr input "host"
    rawOrigin := getOptStr input "rawOrigin"
    candidateOrigin := getOptStr input "candidateOrigin"
    candidateHost := getOptStr input "candidateHost"
    candidateProtocol := getOptStr input "candidateProtocol"
    fullOrigins := ← getStrList input "fullOrigins"
    bareHosts := ← getStrList input "bareHosts"
    customOrigins := ← getStrList input "customOrigins"
    canonicalProtocol := getOptStr input "canonicalProtocol"
    requestIsHttps := ← getBool input "requestIsHttps"
    trustForwardedHeaders := ← getBool input "trustForwardedHeaders"
    forwardedProto := getOptStr input "forwardedProto"
  }
  return toJson (verifyOriginSpec req)

private def handleSameOriginUpgrade (input : Json) : Except String Json := do
  let req : UpgradeOriginRequest := {
    origin := getOptStr input "origin"
    host := getOptStr input "host"
    desktopAppOrigin := getOptStr input "desktopAppOrigin"
    parsedHost := getOptStr input "parsedHost"
    parsedProtocol := getOptStr input "parsedProtocol"
  }
  return toJson (sameOriginUpgradeSpec req)

private def handleCompareSpecificity (input : Json) : Except String Json := do
  let aStrs ← getStrList input "a"
  let bStrs ← getStrList input "b"
  let a ← aStrs.mapM parseSegmentKind
  let b ← bStrs.mapM parseSegmentKind
  return toJson (compareSpecificitySpec a b)

private def windowToJson (w : Window) : Json :=
  Json.mkObj [("count", toJson w.count), ("resetAt", toJson w.resetAt)]

private def handleRateLimitTrace (input : Json) : Except String Json := do
  let maxKeys ← getNat input "maxKeys"
  let lockoutAt ← getNat input "lockoutAt"
  let actionsArr ← (← input.getObjVal? "actions").getArr?
  let mut st : StoreState := { maxKeys := maxKeys, lockoutAt := lockoutAt, entries := [] }
  let mut outputs : Array Json := #[]
  for act in actionsArr do
    let kind ← getStr act "kind"
    let key ← getStr act "key"
    let now ← getNat act "now"
    match kind with
    | "get" =>
      let (st', res) := stepGet st key now
      st := st'
      outputs := outputs.push (match res with | none => Json.null | some w => windowToJson w)
    | "increment" =>
      let windowMs ← getNat act "windowMs"
      let (st', w) := stepIncrement st key windowMs now
      st := st'
      outputs := outputs.push (windowToJson w)
    | "decrement" =>
      st := stepDecrement st key now
      outputs := outputs.push Json.null
    | "reset" =>
      st := stepReset st key
      outputs := outputs.push Json.null
    | other =>
      throw s!"unknown rate-limit action: {other}"
  return Json.arr outputs

private def deltaErrorToStr : DeltaError → String
  | .invalidFormat => "invalid_format"
  | .unsupportedVersion => "unsupported_version"
  | .sizeExceeded => "size_exceeded"
  | .boundsExceeded => "bounds_exceeded"
  | .baseMismatch => "base_mismatch"
  | .targetMismatch => "target_mismatch"
  | .signature => "signature"
  | .integrity => "integrity"

private def phaseToStr : UpdatePhase → String
  | .base => "base"
  | .staged => "staged"
  | .applied => "applied"

private def parseApplyConfig (input : Json) : Except String ApplyConfig := do
  return {
    maxTargetBytes := ← getOptNat input "maxTargetBytes" DEFAULT_MAX_TARGET_BYTES
    maxOperations := ← getOptNat input "maxOperations" DEFAULT_MAX_OPERATIONS
    expectedBaseHash := ← getOptByteList input "expectedBaseHash"
    expectedTargetHash := ← getOptByteList input "expectedTargetHash"
  }

private def handleDeltaApplyBlock (input : Json) : Except String Json := do
  let base ← getByteList input "base"
  let delta ← getByteList input "delta"
  let cfg ← parseApplyConfig input
  match applyBlockDeltaSpec sha256Bytes base delta cfg with
  | .ok out =>
    return Json.mkObj [("ok", toJson true), ("output", bytesToJson out)]
  | .error e =>
    return Json.mkObj [("ok", toJson false), ("code", toJson (deltaErrorToStr e))]

private def handleDeltaAtomicTrace (input : Json) : Except String Json := do
  let base ← getByteList input "base"
  let stepsArr ← (← input.getObjVal? "steps").getArr?
  let mut st := initUpdaterState sha256Bytes base
  let mut outputs : Array Json := #[]
  for step in stepsArr do
    let kind ← getStr step "kind"
    match kind with
    | "rollback" =>
      st := rollbackState st
      outputs := outputs.push (Json.mkObj [
        ("ok", toJson true),
        ("phase", toJson (phaseToStr st.phase)),
        ("activeBytes", bytesToJson st.activeImage)
      ])
    | "apply" =>
      let sigValid ← getBool step "sigValid"
      let delta ← getByteList step "delta"
      let cfg ← parseApplyConfig step
      let (st', res) := applyDeltaAtomicSpec sha256Bytes st sigValid delta cfg
      st := st'
      match res with
      | .ok _ =>
        outputs := outputs.push (Json.mkObj [
          ("ok", toJson true),
          ("phase", toJson (phaseToStr st.phase)),
          ("activeBytes", bytesToJson st.activeImage)
        ])
      | .error e =>
        outputs := outputs.push (Json.mkObj [
          ("ok", toJson false),
          ("code", toJson (deltaErrorToStr e)),
          ("phase", toJson (phaseToStr st.phase)),
          ("activeBytes", bytesToJson st.activeImage)
        ])
    | other => throw s!"unknown delta atomic step: {other}"
  return Json.arr outputs

private def parseFrameType (s : String) : Except String FrameType :=
  match s with
  | "DATA" => .ok .data
  | "ACK" => .ok .ack
  | "END" => .ok .endFrame
  | "ERROR" => .ok .errorFrame
  | "RPC_REQ" => .ok .rpcReq
  | "RPC_RES" => .ok .rpcRes
  | other => .error s!"unknown binary frame type: {other}"

private def frameTypeToStr : FrameType → String
  | .data => "DATA"
  | .ack => "ACK"
  | .endFrame => "END"
  | .errorFrame => "ERROR"
  | .rpcReq => "RPC_REQ"
  | .rpcRes => "RPC_RES"

private def frameErrorToStr : FrameError → String
  | .truncatedHeader => "truncated_header"
  | .invalidMagic => "invalid_magic"
  | .unsupportedVersion => "unsupported_version"
  | .unknownType => "unknown_type"
  | .metaTooLarge => "meta_too_large"
  | .payloadTooLarge => "payload_too_large"
  | .truncatedFrame => "truncated_frame"
  | .outOfRangeChannelId => "out_of_range_channel_id"
  | .outOfRangeSeq => "out_of_range_seq"
  | .outOfRangeFlags => "out_of_range_flags"

private def sendAuthErrorToStr : SendAuthError → String
  | .invalidFrame e => s!"invalid_frame:{frameErrorToStr e}"
  | .channelNotFound => "channel_not_found"
  | .channelAborted => "channel_aborted"
  | .channelClosed => "channel_closed"
  | .invalidChannelId => "invalid_channel_id"
  | .windowMismatch => "window_mismatch"
  | .capabilityDenied => "capability_denied"
  | .noCredits => "no_credits"
  | .nonMonotonicSeq => "non_monotonic_seq"

private def parseRawBinaryFrame (j : Json) : Except String RawBinaryFrame := do
  return {
    version := ← getOptNat j "version" BINARY_FRAME_VERSION
    frameType := ← parseFrameType (← getStr j "frameType")
    flags := ← getOptNat j "flags" 0
    channelId := ← getOptNat j "channelId" 0
    seq := ← getOptNat j "seq" 0
    metaBytes := ← getByteList j "metaBytes"
    payload := ← getByteList j "payload"
  }

private def rawBinaryFrameToJson (f : RawBinaryFrame) : Json :=
  Json.mkObj [
    ("version", toJson f.version),
    ("frameType", toJson (frameTypeToStr f.frameType)),
    ("flags", toJson f.flags),
    ("channelId", toJson f.channelId),
    ("seq", toJson f.seq),
    ("metaBytes", bytesToJson f.metaBytes),
    ("payload", bytesToJson f.payload)
  ]

private def endpointToJson (ep : ChannelEndpoint) : Json :=
  Json.mkObj [
    ("channelId", toJson ep.channelId),
    ("ownerWindow", toJson ep.ownerWindow),
    ("requiredCap", toJson ep.requiredCap),
    ("isOpen", toJson ep.isOpen),
    ("isAborted", toJson ep.isAborted),
    ("sendCredits", toJson ep.sendCredits),
    ("lastSeq", toJson ep.lastSeq)
  ]

private def handleBinaryFrameEncode (input : Json) : Except String Json := do
  let frame ← parseRawBinaryFrame input
  match encodeBinaryFrameSpec frame with
  | .ok wire =>
    return Json.mkObj [("ok", toJson true), ("wire", bytesToJson wire)]
  | .error e =>
    return Json.mkObj [("ok", toJson false), ("error", toJson (frameErrorToStr e))]

private def handleBinaryFrameDecode (input : Json) : Except String Json := do
  let maxPayloadBytes ← getOptNat input "maxPayloadBytes" MAX_U32
  let bytes ← getByteList input "bytes"
  match decodeBinaryFrameChecked maxPayloadBytes bytes with
  | .ok frame =>
    return Json.mkObj [("ok", toJson true), ("frame", rawBinaryFrameToJson frame)]
  | .error e =>
    return Json.mkObj [("ok", toJson false), ("error", toJson (frameErrorToStr e))]

private def handleBinaryChannelAuthorizeSend (input : Json) : Except String Json := do
  let grantsArr ← (← input.getObjVal? "grants").getArr?
  let grants ← grantsArr.toList.mapM (fun g => do
    return ({
      windowId := ← getStr g "windowId"
      capability := ← getStr g "capability"
    } : ChannelCapabilityGrant))
  let endpoint : Option ChannelEndpoint ← match input.getObjVal? "endpoint" with
    | .error _ => pure none
    | .ok Json.null => pure none
    | .ok epJ => do
      pure (some {
        channelId := ← getNat epJ "channelId"
        ownerWindow := ← getStr epJ "ownerWindow"
        requiredCap := ← getStr epJ "requiredCap"
        isOpen := ← getBool epJ "isOpen"
        isAborted := ← getBool epJ "isAborted"
        sendCredits := ← getNat epJ "sendCredits"
        lastSeq := ← getNat epJ "lastSeq"
      })
  let maxPayloadBytes ← getOptNat input "maxPayloadBytes" MAX_U32
  let callerWindow ← getStr input "callerWindow"
  let frame ← parseRawBinaryFrame (← input.getObjVal? "frame")
  match authorizeChannelSendSpec grants endpoint maxPayloadBytes { callerWindow, frame } with
  | .ok ep' =>
    return Json.mkObj [("ok", toJson true), ("endpoint", endpointToJson ep')]
  | .error e =>
    return Json.mkObj [("ok", toJson false), ("error", toJson (sendAuthErrorToStr e))]

private def dispatch (line : String) : Json :=
  match Json.parse line with
  | .error e => Json.mkObj [("ok", toJson false), ("error", toJson s!"json parse error: {e}")]
  | .ok req =>
    let res : Except String Json := do
      let op ← getStr req "op"
      let input ← req.getObjVal? "input"
      match op with
      | "cloneForwardHeaders" => handleCloneForwardHeaders input
      | "uiOriginAllowed" => handleUiOriginAllowed input
      | "bundleBoundaryValid" => handleBundleBoundaryValid input
      | "safeEntryPath" => handleSafeEntryPath input
      | "symlinkStaysInside" => handleSymlinkStaysInside input
      | "verifyOrigin" => handleVerifyOrigin input
      | "sameOriginUpgrade" => handleSameOriginUpgrade input
      | "compareSpecificity" => handleCompareSpecificity input
      | "rateLimitTrace" => handleRateLimitTrace input
      | "deltaApplyBlock" => handleDeltaApplyBlock input
      | "deltaAtomicTrace" => handleDeltaAtomicTrace input
      | "binaryFrameEncode" => handleBinaryFrameEncode input
      | "binaryFrameDecode" => handleBinaryFrameDecode input
      | "binaryChannelAuthorizeSend" => handleBinaryChannelAuthorizeSend input
      | other => throw s!"unknown op: {other}"
    match res with
    | .ok value => Json.mkObj [("ok", toJson true), ("result", value)]
    | .error err => Json.mkObj [("ok", toJson false), ("error", toJson err)]

def main (args : List String) : IO Unit := do
  if args.contains "--serve" then
    let stdin ← IO.getStdin
    let stdout ← IO.getStdout
    while true do
      let line ← stdin.getLine
      if line.isEmpty then
        break
      let trimmed := line.trim
      if !trimmed.isEmpty then
        stdout.putStrLn (dispatch trimmed).compress
        stdout.flush
  else
    IO.println "denext-security-oracle ready"
