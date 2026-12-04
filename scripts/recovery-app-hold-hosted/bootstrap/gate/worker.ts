import { RecoveryAdmission } from "../../../../workers/recovery/admission";
export class SyntheticAdmission extends RecoveryAdmission { async restart() { this.ctx.abort("synthetic app-hold restart"); } }
export default { fetch() { return new Response("Bootstrap unavailable", { status: 503 }); } } satisfies ExportedHandler;
