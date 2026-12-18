/-
  Formal specification of Denext's loopback UI / dev-server origin guard (`src/ui/security.ts`):
  - Non-loopback host is always rejected (DNS-rebinding defence).
  - `Origin: null` is ALWAYS rejected ahead of `Sec-Fetch-Site` (GHSA-jcc7-9wpm-mj36).
  - Present `Sec-Fetch-Site` must be `"same-origin"`, or `"none"` for safe read methods (GET/HEAD).
  - When `Sec-Fetch-Site` is absent and `Origin` is present, its host must match the request host.
-/

namespace DenextSecurity.OriginGuard

structure OriginRequest where
  hostAllowed : Bool
  method : String
  requestHost : String
  origin : Option String
  originHost : Option String
  secFetchSite : Option String
  deriving DecidableEq, Repr

def isMutation (method : String) : Bool :=
  method != "GET" && method != "HEAD"

def uiOriginAllowedSpec (req : OriginRequest) : Bool :=
  if !req.hostAllowed then
    false
  else if req.origin == some "null" then
    false
  else
    match req.secFetchSite with
    | some site =>
      if site.isEmpty then
        match req.origin with
        | none => true
        | some o =>
          if o.isEmpty then true
          else req.originHost == some req.requestHost
      else
        site == "same-origin" || (site == "none" && !isMutation req.method)
    | none =>
      match req.origin with
      | none => true
      | some o =>
        if o.isEmpty then true
        else req.originHost == some req.requestHost

theorem disallowed_host_always_rejected (req : OriginRequest)
    (h : req.hostAllowed = false) :
    uiOriginAllowedSpec req = false := by
  simp [uiOriginAllowedSpec, h]

theorem null_origin_always_rejected (req : OriginRequest)
    (h : req.origin = some "null") :
    uiOriginAllowedSpec req = false := by
  cases ha : req.hostAllowed <;> simp [uiOriginAllowedSpec, ha, h]

theorem cross_site_always_rejected (req : OriginRequest)
    (h : req.secFetchSite = some "cross-site") :
    uiOriginAllowedSpec req = false := by
  cases ha : req.hostAllowed
  · simp [uiOriginAllowedSpec, ha]
  · cases ho : (req.origin == some "null")
    · have hne : ("cross-site" : String).isEmpty = false := by decide
      simp [uiOriginAllowedSpec, ha, ho, h, hne]
    · simp [uiOriginAllowedSpec, ha, ho, h]

theorem mutation_with_site_none_rejected (req : OriginRequest)
    (hs : req.secFetchSite = some "none")
    (hm : isMutation req.method = true) :
    uiOriginAllowedSpec req = false := by
  cases ha : req.hostAllowed
  · simp [uiOriginAllowedSpec, ha]
  · cases ho : (req.origin == some "null")
    · have hne : ("none" : String).isEmpty = false := by decide
      simp [uiOriginAllowedSpec, ha, ho, hs, hm, hne]
    · simp [uiOriginAllowedSpec, ha, ho, hs, hm]

theorem same_origin_non_null_allowed (req : OriginRequest)
    (ha : req.hostAllowed = true)
    (hn : req.origin ≠ some "null")
    (hs : req.secFetchSite = some "same-origin") :
    uiOriginAllowedSpec req = true := by
  have hbeq : (req.origin == some "null") = false := by
    cases h : (req.origin == some "null")
    · rfl
    · exact absurd (beq_iff_eq.mp h) hn
  have hne : ("same-origin" : String).isEmpty = false := by decide
  simp [uiOriginAllowedSpec, ha, hbeq, hs, hne]

-- @denext.export name="uiOriginAllowedSpec" input=json output=json inputType="{ hostAllowed: boolean; method: string; requestHost: string; origin?: string; originHost?: string; secFetchSite?: string }" outputType="boolean" description="Formally verified loopback/dev-server origin guard spec"
@[export denext_ui_origin_allowed_spec]
def exportUiOriginAllowed (req : OriginRequest) : Bool :=
  uiOriginAllowedSpec req

end DenextSecurity.OriginGuard
