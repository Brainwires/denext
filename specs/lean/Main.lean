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
