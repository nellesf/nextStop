import assert from "node:assert/strict";
import test from "node:test";
import { verifiedPowerInventory } from "../../src/domain/verified-power-inventory.js";
import { hardwareGroupMinima } from "../../src/providers/viafrei/power-groups.js";

void test("one supported minimum selects each distinguishable, independently identified power group", () => {
  assert.deepEqual(hardwareGroupMinima([50,400],true),[400]);
  assert.deepEqual(hardwareGroupMinima([50,330,360],true),[300,350]);
  assert.deepEqual(hardwareGroupMinima([50,351,360],true),[350]);
  assert.deepEqual(hardwareGroupMinima([50,330,360],false),[]);
});

void test("the complete public inventories identify the same EVSEs and ratings independently of operator and order", () => {
  for (const prefix of ["PWA", "XYZ"]) {
    const first = `DE${prefix}E1001`, second = `DE${prefix}E1002`;
    const register = [[first,50],[second,400]] as const;
    const published = [[`DE*${prefix}*E1002`,400],[first.toLowerCase(),50]] as const;
    assert.deepEqual(verifiedPowerInventory(register,published),register);
  }
});

void test("an equal count or distribution of powers cannot substitute for matching individual EVSEs", () => {
  const first = "DEPWAE1001", second = "DEPWAE1002";
  const actual = [[first,50],[second,400]] as const;
  for (const invalid of [
    [], [[first,50]], [[null,50],[second,400]], [[first,50],[undefined,400]],
    [[first,50],["DE*PWA*E1001",400]], [[first,400],[second,50]],
    [[first,50],["DEZZZE1002",400]], [[first,50],["serial-1002",400]],
    [[first,0],[second,400]], [[first,50],[second,399.9]], [[first,50],[second,Number.NaN]],
  ] as const) {
    assert.equal(verifiedPowerInventory(actual,invalid),undefined);
    assert.equal(verifiedPowerInventory(invalid,actual),undefined);
  }
  assert.equal(verifiedPowerInventory([],[]),undefined);
});
