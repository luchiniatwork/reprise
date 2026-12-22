import Reprise.Proofs.Verification.Static.Literal

namespace Reprise.Verification.Static.Order

/-- The complete compiled Order v2 artifact. tests/Static.lean recompiles
examples/order.machine.json and checks *all* serialized fields. -/
def definition : Definition := compiled% r#"
{"version": "2",
 "sourceMap":
 {"shipped": "/machine/states/shipped",
  "open:on:CANCEL:0": "/machine/states/open/on/CANCEL",
  "open.readyToShip:on:DISPATCHED:0":
  "/machine/states/open/states/readyToShip/on/DISPATCHED",
  "open.readyToShip": "/machine/states/open/states/readyToShip",
  "open.awaitingPayment:on:PAYMENT_RECEIVED:0":
  "/machine/states/open/states/awaitingPayment/on/PAYMENT_RECEIVED",
  "open.awaitingPayment": "/machine/states/open/states/awaitingPayment",
  "open": "/machine/states/open",
  "cancelled": "/machine/states/cancelled"},
 "recovery": {"policies": {}, "order": [], "landing": {}},
 "publicView": {"customerId": "$input.customerId"},
 "public":
 {"view": {"customerId": "id"},
  "version": "2",
  "tags": ["open"],
  "paths":
  ["cancelled", "open", "open.awaitingPayment", "open.readyToShip", "shipped"],
  "machine": "Order",
  "indexes": ["customerId"],
  "events": {"PAYMENT_RECEIVED": {}, "DISPATCHED": {}, "CANCEL": {}}},
 "profile": "reprise-core/1",
 "input": {"customerId": "id"},
 "initial": "open",
 "id": "Order",
 "graph":
 {"transitions":
  [{"trigger": "on",
    "target": "cancelled",
    "source": "open",
    "raise": [],
    "id": "open:on:CANCEL:0",
    "guard": null,
    "event": "CANCEL",
    "deny": false,
    "assign": []},
   {"trigger": "on",
    "target": "open.readyToShip",
    "source": "open.awaitingPayment",
    "raise": [],
    "id": "open.awaitingPayment:on:PAYMENT_RECEIVED:0",
    "guard": null,
    "event": "PAYMENT_RECEIVED",
    "deny": false,
    "assign": []},
   {"trigger": "on",
    "target": "shipped",
    "source": "open.readyToShip",
    "raise": [],
    "id": "open.readyToShip:on:DISPATCHED:0",
    "guard": null,
    "event": "DISPATCHED",
    "deny": false,
    "assign": []}],
  "nodes":
  [{"tags": [],
    "parent": null,
    "invoke": null,
    "initial": null,
    "id": "cancelled",
    "final": true,
    "alias": null},
   {"tags": ["open"],
    "parent": null,
    "invoke": null,
    "initial": "open.awaitingPayment",
    "id": "open",
    "final": false,
    "alias": null},
   {"tags": [],
    "parent": "open",
    "invoke": null,
    "initial": null,
    "id": "open.awaitingPayment",
    "final": false,
    "alias": null},
   {"tags": [],
    "parent": "open",
    "invoke": null,
    "initial": null,
    "id": "open.readyToShip",
    "final": false,
    "alias": null},
   {"tags": [],
    "parent": null,
    "invoke": null,
    "initial": null,
    "id": "shipped",
    "final": true,
    "alias": "shipped"}]},
 "fingerprint":
 "sha256:19124b6bae445553947084a818944bb136f5f56d504a8740e93c61888617c3f5",
 "contextSchema": {},
 "context": {},
 "children": {},
 "bindings": {"workers": {}, "format": "bindings/1"}}
"#

def payment : Certificate := ⟨definition.fingerprint, paidBeforeShipping, [
  ("open.awaitingPayment", []),
  ("open.readyToShip", [.previouslyAccepted "PAYMENT_RECEIVED"]),
  ("cancelled", []),
  ("cancelled", [.previouslyAccepted "PAYMENT_RECEIVED"]),
  ("shipped", [.previouslyAccepted "PAYMENT_RECEIVED"])
]⟩

def cancellation : Certificate := ⟨definition.fingerprint, noShippingAfterCancellation, [
  ("open.awaitingPayment", []),
  ("open.readyToShip", []),
  ("cancelled", [.previouslyIn "cancelled"]),
  ("shipped", [])
]⟩

set_option maxRecDepth 8192
set_option maxHeartbeats 5000000

theorem paid : paidBeforeShipping.Safe definition :=
  sound (cert := payment) (by decide +kernel)

theorem cancelled : noShippingAfterCancellation.Safe definition :=
  sound (cert := cancellation) (by decide +kernel)

end Reprise.Verification.Static.Order
