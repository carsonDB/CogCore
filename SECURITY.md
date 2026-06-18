# CogCore sandbox security model

CogCore executes authored code in a dedicated Web Worker and terminates the
worker when the RPC request is aborted or exceeds its timeout. This protects the
host UI from ordinary failures and runaway execution.

The worker runtime is not a cryptographic or hostile-code security boundary.
Authored JavaScript executes through `Function` inside the worker realm and may
access capabilities that the hosting application exposes to that worker.
Applications must therefore:

- treat generated code as application-controlled code, not arbitrary third-party code;
- apply a restrictive Content Security Policy and worker policy;
- avoid placing credentials or privileged network clients in worker globals;
- validate all host API arguments and returned state;
- enforce RPC timeouts and terminate failed workers;
- perform privileged operations in a separately permissioned service.

The validation and runtime-guard layers are correctness boundaries: they reject
values and API operations outside declared schemas. They do not convert the
worker into a secure multi-tenant JavaScript isolate.
