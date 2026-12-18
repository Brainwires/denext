/-
  Formal specification of Denext's state-changing RPC CSRF & WebSocket origin gates
  (`src/server/origin-check.ts`):
  1. `verifyOriginSpec` (`verifyOrigin`):
     - Missing `Host` header is always rejected.
     - Custom-scheme desktop origins are accepted iff byte-equal to an explicit `customOrigins` entry.
     - Otherwise a parsed web (`http:` / `https:`) `Origin` (falling back to `Referer`) is required.
     - Matches full-origin allowlist (scheme-strict), bare-host allowlist, or own `Host`
       (rejecting an `http:` downgrade whenever the site is known HTTPS via `canonicalOrigin`,
       trusted `x-forwarded-proto: https`, or `https:` request URL).
  2. `sameOriginUpgradeSpec` (`sameOriginUpgrade`):
     - Requires both `Origin` and `Host`.
     - Accepts exact `desktopAppOrigin` or web `http(s)` origin whose host equals `Host`.
-/

namespace DenextSecurity.ServerActionCsrf

structure ActionOriginRequest where
  host : Option String
  rawOrigin : Option String
  candidateOrigin : Option String
  candidateHost : Option String
  candidateProtocol : Option String
  fullOrigins : List String
  bareHosts : List String
  customOrigins : List String
  canonicalProtocol : Option String
  requestIsHttps : Bool
  trustForwardedHeaders : Bool
  forwardedProto : Option String
  deriving DecidableEq, Repr

def isWebProtocol (proto : Option String) : Bool :=
  proto == some "http:" || proto == some "https:"

def isKnownHttps (req : ActionOriginRequest) : Bool :=
  match req.canonicalProtocol with
  | some p => p == "https:"
  | none =>
    match req.trustForwardedHeaders, req.forwardedProto with
    | true, some fp => fp == "https"
    | _, _ => req.requestIsHttps

def verifyOriginSpec (req : ActionOriginRequest) : Bool :=
  match req.host with
  | none => false
  | some host =>
    if host.isEmpty then
      false
    else
      match req.rawOrigin with
      | some raw =>
        if req.customOrigins.contains raw then
          true
        else
          match req.candidateOrigin, req.candidateHost with
          | some candOrigin, some candHost =>
            if !isWebProtocol req.candidateProtocol then
              false
            else if req.fullOrigins.contains candOrigin then
              true
            else if req.bareHosts.contains candHost then
              true
            else if candHost == host then
              !isKnownHttps req || req.candidateProtocol == some "https:"
            else
              false
          | _, _ => false
      | none =>
        match req.candidateOrigin, req.candidateHost with
        | some candOrigin, some candHost =>
          if !isWebProtocol req.candidateProtocol then
            false
          else if req.fullOrigins.contains candOrigin then
            true
          else if req.bareHosts.contains candHost then
            true
          else if candHost == host then
            !isKnownHttps req || req.candidateProtocol == some "https:"
          else
            false
        | _, _ => false

structure UpgradeOriginRequest where
  origin : Option String
  host : Option String
  desktopAppOrigin : Option String
  parsedHost : Option String
  parsedProtocol : Option String
  deriving DecidableEq, Repr

def sameOriginUpgradeSpec (req : UpgradeOriginRequest) : Bool :=
  match req.origin, req.host with
  | some o, some h =>
    if o.isEmpty || h.isEmpty then
      false
    else if req.desktopAppOrigin == some o then
      true
    else
      isWebProtocol req.parsedProtocol && req.parsedHost == some h
  | _, _ => false

theorem missing_host_always_rejected (req : ActionOriginRequest) (h : req.host = none) :
    verifyOriginSpec req = false := by
  simp [verifyOriginSpec, h]

theorem empty_host_always_rejected (req : ActionOriginRequest) (h : req.host = some "") :
    verifyOriginSpec req = false := by
  have he : ("" : String).isEmpty = true := by decide
  simp [verifyOriginSpec, h, he]

theorem missing_candidate_non_custom_rejected (req : ActionOriginRequest)
    (hNoCand : req.candidateOrigin = none)
    (hNoCustom : ∀ r, req.rawOrigin = some r → r ∉ req.customOrigins) :
    verifyOriginSpec req = false := by
  unfold verifyOriginSpec
  cases hh : req.host with
  | none => rfl
  | some host =>
    by_cases he : host.isEmpty = true
    · simp [he]
    · simp only [he, ↓reduceIte]
      cases ho : req.rawOrigin with
      | none => simp [hNoCand]
      | some r =>
        have hc := hNoCustom r ho
        simp [hc, hNoCand]

theorem non_web_protocol_non_custom_rejected (req : ActionOriginRequest)
    (hNonWeb : isWebProtocol req.candidateProtocol = false)
    (hNoCustom : ∀ r, req.rawOrigin = some r → r ∉ req.customOrigins) :
    verifyOriginSpec req = false := by
  unfold verifyOriginSpec
  cases hh : req.host with
  | none => rfl
  | some host =>
    by_cases he : host.isEmpty = true
    · simp [he]
    · simp only [he, ↓reduceIte]
      cases ho : req.rawOrigin with
      | none =>
        cases hco : req.candidateOrigin <;> cases hch : req.candidateHost <;> simp [hNonWeb]
      | some r =>
        have hc := hNoCustom r ho
        cases hco : req.candidateOrigin <;> cases hch : req.candidateHost <;> simp [hc, hNonWeb]

theorem http_downgrade_on_known_https_rejected (req : ActionOriginRequest)
    (hHttps : isKnownHttps req = true)
    (hHttp : req.candidateProtocol = some "http:")
    (hNoCustom : ∀ r, req.rawOrigin = some r → r ∉ req.customOrigins)
    (hNoFull : ∀ o, req.candidateOrigin = some o → o ∉ req.fullOrigins)
    (hNoBare : ∀ h, req.candidateHost = some h → h ∉ req.bareHosts) :
    verifyOriginSpec req = false := by
  unfold verifyOriginSpec
  have hWeb : isWebProtocol (some "http:") = true := by decide
  have hNotHttps : ((some "http:" : Option String) == some "https:") = false := by decide
  cases hh : req.host with
  | none => rfl
  | some host =>
    by_cases he : host.isEmpty = true
    · simp [he]
    · simp only [he, ↓reduceIte]
      cases ho : req.rawOrigin with
      | none =>
        cases hco : req.candidateOrigin with
        | none => rfl
        | some co =>
          cases hch : req.candidateHost with
          | none => rfl
          | some ch =>
            simp [hHttp, hWeb, hNoFull co hco, hNoBare ch hch, hHttps, hNotHttps]
      | some r =>
        have hc := hNoCustom r ho
        cases hco : req.candidateOrigin with
        | none => simp [hc]
        | some co =>
          cases hch : req.candidateHost with
          | none => simp [hc]
          | some ch =>
            simp [hc, hHttp, hWeb, hNoFull co hco, hNoBare ch hch, hHttps, hNotHttps]

theorem untrusted_forwarded_proto_ignored (req : ActionOriginRequest)
    (hUntrusted : req.trustForwardedHeaders = false)
    (hNoCanon : req.canonicalProtocol = none)
    (hNoReq : req.requestIsHttps = false) :
    isKnownHttps req = false := by
  simp [isKnownHttps, hUntrusted, hNoCanon, hNoReq]

theorem canonical_https_overrides_proxy (req : ActionOriginRequest)
    (hCanon : req.canonicalProtocol = some "https:") :
    isKnownHttps req = true := by
  simp [isKnownHttps, hCanon]

theorem upgrade_missing_origin_rejected (req : UpgradeOriginRequest) (h : req.origin = none) :
    sameOriginUpgradeSpec req = false := by
  simp [sameOriginUpgradeSpec, h]

theorem upgrade_missing_host_rejected (req : UpgradeOriginRequest) (h : req.host = none) :
    sameOriginUpgradeSpec req = false := by
  cases ho : req.origin <;> simp [sameOriginUpgradeSpec, ho, h]

theorem upgrade_exact_desktop_origin_allowed (req : UpgradeOriginRequest)
    (o h : String)
    (ho : req.origin = some o) (hh : req.host = some h)
    (hneO : o.isEmpty = false) (hneH : h.isEmpty = false)
    (hd : req.desktopAppOrigin = some o) :
    sameOriginUpgradeSpec req = true := by
  simp [sameOriginUpgradeSpec, ho, hh, hneO, hneH, hd]

-- @denext.export name="verifyOriginSpec" input=json output=json inputType="ActionOriginRequest" outputType="boolean" description="Formally verified Server Action / RPC CSRF origin gate"
@[export denext_verify_origin_spec]
def exportVerifyOrigin (req : ActionOriginRequest) : Bool :=
  verifyOriginSpec req

-- @denext.export name="sameOriginUpgradeSpec" input=json output=json inputType="UpgradeOriginRequest" outputType="boolean" description="Formally verified WebSocket upgrade same-origin gate"
@[export denext_same_origin_upgrade_spec]
def exportSameOriginUpgrade (req : UpgradeOriginRequest) : Bool :=
  sameOriginUpgradeSpec req

end DenextSecurity.ServerActionCsrf
