import assert from "node:assert/strict";
import { test } from "node:test";
import type { GermanSiteInventory } from "../../src/domain/live-provider.js";
import { correctedLocalRegister, type PowerRegisterOutlet } from "../../src/domain/local-site-power.js";
import { uniqueLocalSite } from "../../src/domain/local-site-proof.js";
import type { NormalizedChargingLocation } from "../../src/domain/normalized-charging.js";
import { GermanSiteCatalogue } from "../../src/providers/mobilithek/site-inventories.js";
import { fetchedAt, records, register, reportedAt, site } from "../fixtures/merklingen.js";
import { location, registerLocations } from "../fixtures/seligweiler.js";

const now = new Date(fetchedAt);
function outlets(locations: NormalizedChargingLocation[]): PowerRegisterOutlet[] {
  return locations.flatMap(l=>l.chargingPoints.map(p=>({
    id:p.id,location:l.id,operator:l.operatorName,name:l.name,...l.coordinate,
    street:l.address.street!,number:l.address.houseNumber!,city:l.address.city!,postal:l.address.postalCode!,
    sourceReference:p.sourceReference,locationReference:l.sourceReference,directional:false,
    key:null,providerKey:null,native:null,decision:p.identityDecision,power:p.maximumPowerKW,
    connectors:p.connectors.map(c=>({...c,maximumPowerKW:c.maximumPowerKW!})),
  })));
}

void test("the bounded local proof corrects an isolated anonymous group in either direction without assigning keys",()=>{
  const rows = outlets(records.map(r=>r.location));
  for (const kw of [150,400]) {
    const inventory = {...site,geographicUnique:false,hasNeighbourhoodReceipt:false,
      points:site.points.map(p=>p.powerKW===400 ? {...p,powerKW:kw} : p).toReversed()};
    const effective = correctedLocalRegister(rows,inventory,register,now)!;
    assert.deepEqual(effective.map(r=>r.power),[...Array<number>(16).fill(350),...Array<number>(8).fill(kw)]);
    assert.ok(effective.every(r=>!r.native && !r.key && r.power===r.connectors[0]?.maximumPowerKW));
    const corrections = new Map([[inventory,effective]]);
    assert.equal(uniqueLocalSite(rows[0]!,rows,[inventory],[],corrections),inventory);
    const rival = {...inventory,locationId:"222"};
    assert.equal(uniqueLocalSite(rows[0]!,rows,[inventory,rival],[],corrections),undefined);
  }
  assert.equal(rows.filter(r=>r.power===200).length,8);
});

void test("identified outlets can move in opposite directions only with a complete matching inventory",()=>{
  const rows = outlets(records.map(r=>r.location)).slice(0,2).map((r,i)=>{
    const key = site.points[i]!.evseKey;
    return {...r,native:key,key,providerKey:key,decision:"exact"};
  });
  const inventory = {...site,points:site.points.slice(0,2).map((p,i)=>({...p,powerKW:i ? 400 : 150})).toReversed()};
  assert.deepEqual(correctedLocalRegister(rows,inventory,register,now)?.map(r=>r.power),[150,400]);
  for (const edit of [{key:null},{native:null},{providerKey:null},{directional:true},
    {key:rows[1]!.key,providerKey:rows[1]!.key,native:rows[1]!.key}]) {
    assert.equal(correctedLocalRegister([{...rows[0]!,...edit},rows[1]!],inventory,register,now),undefined);
  }
});

void test("Seligweiler requires the complete direct publication, single pin and retained negative evidence",()=>{
  const catalogue = new GermanSiteCatalogue("tesla_de",reportedAt);
  catalogue.add(location(),fetchedAt);
  const inventory: GermanSiteInventory = {...catalogue.result()[0]!,geographicUnique:false};
  const rows = outlets(registerLocations);
  const corrected = correctedLocalRegister(rows,inventory,register,now)!;
  assert.equal(corrected.filter(r=>r.power>=250).length,36);
  const proof = new Map([[inventory,corrected]]);
  const negative = {...inventory,operatorNames:[inventory.operatorName]};
  assert.equal(uniqueLocalSite(rows[0]!,rows,[inventory],[negative],proof),inventory);
  assert.equal(uniqueLocalSite(rows[0]!,rows,[inventory],[{...negative,locationId:"123"}],proof),undefined);
  for (const edit of [
    {points:inventory.points.slice(1)}, {points:[inventory.points[1]!,...inventory.points.slice(1)]},
    {providerId:"chargecloud" as const},{observedAt:"2026-10-10"},{fetchedAt:"2027-01-01"},{repairedPostcode:true as const},
    {points:[{...inventory.points[0]!,powerKW:350},...inventory.points.slice(1)]},
    {longitude:10.034},{address:"Seligweiler 2"},
  ]) assert.equal(correctedLocalRegister(rows,{...inventory,...edit},register,now),undefined);
  for (const edit of [{directional:true},{latitude:rows[0]!.latitude+.00001},{native:"DE*TSL*E123"},{id:rows[1]!.id}]) {
    assert.equal(correctedLocalRegister([{...rows[0]!,...edit},...rows.slice(1)],inventory,register,now),undefined);
  }
});

void test("the maximum local power selection fits signed snapshot and availability tokens",async()=>{
  const {randomUUID} = await import("node:crypto");
  const {SignedPaginationCodec} = await import("../../src/application/signed-pagination.js");
  const {AvailabilityContextCodec, availabilityLimits} = await import("../../src/application/candidate-availability.js");
  const secret="test-key-for-a-bounded-local-selection";
  const page=new SignedPaginationCodec(secret), live=new AvailabilityContextCodec(secret);
  const powerAnchors=Array.from({length:availabilityLimits.maximumSiteRefreshesPerRead},()=>randomUUID()).sort();
  const projectionId=randomUUID(),nonce=randomUUID(),expiresAt=+now+3600000;
  const snapshot={kind:"snapshot" as const,version:3 as const,projectionId,foodProjectionId:randomUUID(),
    requestFingerprint:"c".repeat(64),availabilitySnapshotIds:[],availabilityNonce:nonce,
    availabilityExpiresAt:expiresAt,powerAnchors};
  const context={projectionId,nonce,expiresAt,powerAnchors,minimumPowerKW:250 as const,candidateKind:"park" as const,
    germanStatusPolicy:"lastReported" as const};
  const token=page.encode(snapshot);
  assert.ok(token.length<=512);
  assert.deepEqual(page.decodeSnapshot(token),snapshot);
  assert.deepEqual(live.decode(live.encode(context),now),context);
  assert.throws(()=>page.decodeSnapshot(page.encode({...snapshot,powerAnchors:[...powerAnchors,randomUUID()]})));
  assert.throws(()=>live.decode(live.encode({...context,powerAnchors:[...powerAnchors,powerAnchors[0]!]}),now));
});
