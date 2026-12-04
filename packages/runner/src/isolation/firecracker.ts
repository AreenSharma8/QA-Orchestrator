import fs from "node:fs";
import { RunnerUnavailable, type Runner, type Sandbox, type SandboxSpec } from "./runner.ts";

/**
 * microVM tier (stub). The intended design, for a Linux host with KVM:
 *   - each step gets a Firecracker microVM booted from a read-only root image (kernel + ext4 with Node, Playwright and
 *     Chromium), a fresh writable overlay disk for /out, and its own TAP device;
 *   - the TAP device's only route is the same egress proxy as the Docker tier (policy per run);
 *   - the jailer runs each VM in its own chroot, user and cgroup (CPU, memory, process limits) with a seccomp filter;
 *   - exec goes over vsock to an agent in the VM; collectEvidence reads the overlay disk after the VM stops.
 * Not built here: this laptop has KVM inside WSL2, but 8 GB of RAM cannot hold a pool of microVMs next to everything
 * else. available() reports why, and the tier policy falls back to hardened Docker.
 *
 * Settings when implemented: QA_FIRECRACKER_BIN (firecracker), QA_JAILER_BIN, QA_FC_KERNEL, QA_FC_ROOTFS.
 */
export class FirecrackerRunner implements Runner {
  readonly tier = "microvm" as const;
  async available() {
    if (process.platform !== "linux") return { ok: false, reason: "Firecracker needs a Linux host (this is " + process.platform + ")" };
    if (!fs.existsSync("/dev/kvm")) return { ok: false, reason: "no /dev/kvm on this host" };
    for (const v of ["QA_FIRECRACKER_BIN", "QA_FC_KERNEL", "QA_FC_ROOTFS"]) if (!process.env[v]) return { ok: false, reason: `${v} is not set` };
    return { ok: false, reason: "the Firecracker runner is a stub in this version" };
  }
  async start(_spec: SandboxSpec): Promise<Sandbox> {
    const a = await this.available();
    throw new RunnerUnavailable("microvm", a.reason ?? "not implemented");
  }
}
