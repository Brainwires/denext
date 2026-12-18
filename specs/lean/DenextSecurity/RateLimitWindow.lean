/-
  Formal stateful specification of Denext's in-memory fixed-window rate-limit store
  (`src/server/auth/rate-limit.ts`, `inMemoryRateLimitStore`):
  - Fixed windows: hitting an open (`resetAt > now`) key increments `count` by 1 and NEVER stretches
    `resetAt`.
  - Expiry: once `resetAt ≤ now`, the window is dropped and the next hit opens a fresh window with
    `count = 1` and `resetAt = now + windowMs`.
  - Lockout-protected eviction: when `maxKeys` is reached on a new key, eviction drops expired
    windows and live windows with `count < lockoutAt`, NEVER dropping a live locked-out key
    (`resetAt > now ∧ count ≥ lockoutAt`). When every key is locked out and `size ≥ maxKeys`,
    the new key is refused with a saturated window (`count = maxSafeInt`) without touching state.
-/

namespace DenextSecurity.RateLimitWindow

structure Window where
  count : Nat
  resetAt : Nat
  deriving DecidableEq, Repr

structure Entry where
  key : String
  win : Window
  deriving DecidableEq, Repr

structure StoreState where
  maxKeys : Nat
  lockoutAt : Nat
  entries : List Entry
  deriving DecidableEq, Repr

def MAX_SAFE_INT : Nat := 9007199254740991

def isLive (w : Window) (now : Nat) : Bool :=
  now < w.resetAt

def isLockedOut (w : Window) (now lockoutAt : Nat) : Bool :=
  isLive w now && lockoutAt ≤ w.count

def removeKey (entries : List Entry) (key : String) : List Entry :=
  entries.filter (fun e => e.key != key)

def findEntry (entries : List Entry) (key : String) : Option Window :=
  match entries.find? (fun e => e.key == key) with
  | some e => some e.win
  | none => none

def evictTarget (maxKeys : Nat) : Nat :=
  let t := (maxKeys * 9) / 10
  if t < 1 then 1 else t

def evictLoop (now lockoutAt target : Nat) : List Entry → Nat → List Entry
  | [], _ => []
  | e :: rest, size =>
    if size < target then
      e :: rest
    else if !isLive e.win now || e.win.count < lockoutAt then
      evictLoop now lockoutAt target rest (size - 1)
    else
      e :: evictLoop now lockoutAt target rest size

def evictEntries (entries : List Entry) (now maxKeys lockoutAt : Nat) : List Entry :=
  evictLoop now lockoutAt (evictTarget maxKeys) entries entries.length

def stepGet (st : StoreState) (key : String) (now : Nat) : StoreState × Option Window :=
  match findEntry st.entries key with
  | none => (st, none)
  | some w =>
    if isLive w now then
      (st, some w)
    else
      ({ st with entries := removeKey st.entries key }, none)

def stepIncrement (st : StoreState) (key : String) (windowMs now : Nat) : StoreState × Window :=
  let (st1, existing) := stepGet st key now
  match existing with
  | some w =>
    let w' : Window := { count := w.count + 1, resetAt := w.resetAt }
    let entries' := removeKey st1.entries key ++ [{ key := key, win := w' }]
    ({ st1 with entries := entries' }, w')
  | none =>
    if st1.entries.length ≥ st1.maxKeys then
      let evicted := evictEntries st1.entries now st1.maxKeys st1.lockoutAt
      if evicted.length < st1.maxKeys then
        let w' : Window := { count := 1, resetAt := now + windowMs }
        ({ st1 with entries := evicted ++ [{ key := key, win := w' }] }, w')
      else
        ({ st1 with entries := evicted }, { count := MAX_SAFE_INT, resetAt := now + windowMs })
    else
      let w' : Window := { count := 1, resetAt := now + windowMs }
      ({ st1 with entries := st1.entries ++ [{ key := key, win := w' }] }, w')

def stepReset (st : StoreState) (key : String) : StoreState :=
  { st with entries := removeKey st.entries key }

def stepDecrement (st : StoreState) (key : String) (now : Nat) : StoreState :=
  let (st1, existing) := stepGet st key now
  match existing with
  | none => st1
  | some w =>
    if w.count > 0 then
      let entries' := st1.entries.map (fun e =>
        if e.key == key then { e with win := { w with count := w.count - 1 } } else e)
      { st1 with entries := entries' }
    else
      st1

theorem evictLoop_preserves_locked_out
    (now lockoutAt target : Nat)
    (entries : List Entry) (size : Nat) (e : Entry)
    (hMem : e ∈ entries)
    (hLocked : isLockedOut e.win now lockoutAt = true) :
    e ∈ evictLoop now lockoutAt target entries size := by
  induction entries generalizing size with
  | nil => cases hMem
  | cons hd tl ih =>
    unfold evictLoop
    by_cases hs : size < target
    · simp [hs, hMem]
    · simp only [hs, ↓reduceIte]
      simp [List.mem_cons] at hMem
      cases hMem with
      | inl hEq =>
        subst hEq
        simp [isLockedOut] at hLocked
        have hLive : isLive e.win now = true := hLocked.1
        have hGe : lockoutAt ≤ e.win.count := hLocked.2
        have hNotLt : ¬(e.win.count < lockoutAt) := Nat.not_lt.mpr hGe
        simp [hLive, hNotLt]
      | inr hTail =>
        by_cases hDrop : (!isLive hd.win now || decide (hd.win.count < lockoutAt)) = true
        · simp only [hDrop, ↓reduceIte]
          exact ih (size - 1) hTail
        · simp only [hDrop, ↓reduceIte]
          exact List.mem_cons_of_mem hd (ih size hTail)

theorem evict_never_drops_locked_out_key
    (entries : List Entry) (now maxKeys lockoutAt : Nat) (e : Entry)
    (hMem : e ∈ entries)
    (hLocked : isLockedOut e.win now lockoutAt = true) :
    e ∈ evictEntries entries now maxKeys lockoutAt :=
  evictLoop_preserves_locked_out now lockoutAt (evictTarget maxKeys) entries entries.length e hMem hLocked

theorem increment_open_window_preserves_resetAt
    (st : StoreState) (key : String) (windowMs now : Nat) (w : Window)
    (hFound : findEntry st.entries key = some w)
    (hLive : isLive w now = true) :
    (stepIncrement st key windowMs now).2 = { count := w.count + 1, resetAt := w.resetAt } := by
  simp [stepIncrement, stepGet, hFound, hLive]

theorem increment_expired_window_starts_at_one
    (st : StoreState) (key : String) (windowMs now : Nat) (w : Window)
    (hFound : findEntry st.entries key = some w)
    (hExp : isLive w now = false)
    (hRoom : (removeKey st.entries key).length < st.maxKeys) :
    (stepIncrement st key windowMs now).2 = { count := 1, resetAt := now + windowMs } := by
  have hNotGe : ¬((removeKey st.entries key).length ≥ st.maxKeys) := Nat.not_le.mpr hRoom
  simp [stepIncrement, stepGet, hFound, hExp, hNotGe]

-- @denext.export name="rateLimitStepSpec" input=json output=json inputType="RateLimitStepInput" outputType="RateLimitStepOutput" description="Formally verified fixed-window rate-limit store transition spec"
@[export denext_rate_limit_increment_spec]
def exportStepIncrement (st : StoreState) (key : String) (windowMs now : Nat) : StoreState × Window :=
  stepIncrement st key windowMs now

end DenextSecurity.RateLimitWindow
