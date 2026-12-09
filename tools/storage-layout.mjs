// Writes contracts/storage-layout.json from `forge inspect`: the storage slots and struct offsets the browser's
// two-node reads depend on (ARCHITECTURE 8k). packages/chain/test/layout.test.ts checks the reads against it, so a
// contract change that moves a slot fails the tests until the readers are updated with it.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const out = {};
for (const c of ["MizuhikiRegistry", "CapsuleVault", "AnchorBook", "ShopEscrow", "RecoveryVault"]) {
  const d = JSON.parse(
    execFileSync("forge", ["inspect", c, "storageLayout", "--json"], {
      cwd: "contracts",
      stdio: ["ignore", "pipe", "ignore"],
    }),
  );
  out[c] = {
    storage: d.storage.map((s) => ({ label: s.label, slot: s.slot, offset: s.offset, type: s.type })),
    structs: Object.fromEntries(
      Object.entries(d.types)
        .filter(([k, v]) => k.startsWith("t_struct") && v.members)
        .map(([k, v]) => [
          k.split("(")[1].split(")")[0],
          v.members.map((m) => ({ label: m.label, slot: m.slot, offset: m.offset })),
        ]),
    ),
  };
}
writeFileSync("contracts/storage-layout.json", `${JSON.stringify(out, null, 2)}\n`);
console.log("wrote contracts/storage-layout.json");
