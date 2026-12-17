/-
  Formal specification of Denext's Server/Client module-graph isolation invariant:
  A module graph assigns each module a role (`serverOnly`, `shared`, `client`) and a list
  of direct imports. The boundary validator rejects any edge from a `client` module (or any
  module reachable from a `client` entry) into a `serverOnly` module.

  Main theorem (`validated_graph_isolates_server_only`):
  If every edge in the graph satisfies the local role invariant (client-reachable modules only
  import client-reachable modules, and no client-reachable module is `serverOnly`), then no
  directed import path of any length can reach a `serverOnly` module from a `client` module.
-/

namespace DenextSecurity.BundleBoundary

inductive ModuleRole where
  | serverOnly
  | shared
  | client
  deriving DecidableEq, Repr

structure Edge where
  fromId : Nat
  toId : Nat
  deriving DecidableEq, Repr

inductive Reachable (edges : List Edge) : Nat → Nat → Prop where
  | refl (u : Nat) : Reachable edges u u
  | step {u v w : Nat} : Edge.mk u v ∈ edges → Reachable edges v w → Reachable edges u w

def isClientReachable (roleOf : Nat → ModuleRole) (edges : List Edge) (id : Nat) : Prop :=
  ∃ c, roleOf c = ModuleRole.client ∧ Reachable edges c id

def edgeSafe (inClientBundle : Nat → Bool) (roleOf : Nat → ModuleRole) (e : Edge) : Bool :=
  if inClientBundle e.fromId then
    inClientBundle e.toId && (roleOf e.toId != ModuleRole.serverOnly)
  else
    true

def bundleBoundaryValid
    (inClientBundle : Nat → Bool)
    (roleOf : Nat → ModuleRole)
    (edges : List Edge) : Bool :=
  edges.all (edgeSafe inClientBundle roleOf)

theorem reachability_preserves_client_bundle
    (inClientBundle : Nat → Bool)
    (roleOf : Nat → ModuleRole)
    (edges : List Edge)
    (hValid : bundleBoundaryValid inClientBundle roleOf edges = true)
    {u v : Nat}
    (hReach : Reachable edges u v)
    (hStart : inClientBundle u = true) :
    inClientBundle v = true := by
  induction hReach with
  | refl _ => exact hStart
  | @step a b c hEdge _ ih =>
    have hAll := List.all_eq_true.mp hValid ⟨a, b⟩ hEdge
    simp [edgeSafe, hStart] at hAll
    exact ih hAll.1

theorem validated_graph_isolates_server_only
    (inClientBundle : Nat → Bool)
    (roleOf : Nat → ModuleRole)
    (edges : List Edge)
    (hValid : bundleBoundaryValid inClientBundle roleOf edges = true)
    (hNoServerInClient : ∀ m, inClientBundle m = true → roleOf m ≠ ModuleRole.serverOnly)
    (hClientsIncluded : ∀ m, roleOf m = ModuleRole.client → inClientBundle m = true)
    {clientMod targetMod : Nat}
    (hClient : roleOf clientMod = ModuleRole.client)
    (hReach : Reachable edges clientMod targetMod) :
    roleOf targetMod ≠ ModuleRole.serverOnly := by
  have hIn : inClientBundle targetMod = true :=
    reachability_preserves_client_bundle inClientBundle roleOf edges hValid hReach
      (hClientsIncluded clientMod hClient)
  exact hNoServerInClient targetMod hIn

end DenextSecurity.BundleBoundary
