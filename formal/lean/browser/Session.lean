import Reprise.Bridge

/- Same lifetime as Main.lean, but the caller supplies one JSON request at a time. -/
@[export reprise_open]
def browserOpen : BaseIO (IO.Ref Reprise.Local.Session) := IO.mkRef {}

@[export reprise_dispatch]
def browserDispatch (session : IO.Ref Reprise.Local.Session) (request : String) : IO String :=
  Reprise.Bridge.respondWith (some session) request
