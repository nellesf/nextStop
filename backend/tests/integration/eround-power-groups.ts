import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { buildChargingCampusProjection, buildChargingParkProjection } from "../../src/domain/charging-park-projection.js";
import type { MinimumPowerKW } from "../../src/domain/candidate-search.js";
import type { NormalizedLocationObservation } from "../../src/domain/normalized-charging.js";
import { PostgresCandidateAvailability } from "../../src/persistence/postgres-candidate-availability.js";
import { ProjectionWriter } from "../../src/persistence/projection-writer.js";
import { refreshViaFreiSite } from "../../src/persistence/viafrei-cache.js";
import { bundesnetzagenturDescriptor } from "../../src/providers/bundesnetzagentur/descriptor.js";
import { ViaFreiClient } from "../../src/providers/viafrei/client.js";
import { registerCCS } from "../../src/providers/viafrei/reviewed-site-addresses.js";
import sample from "../fixtures/viafrei/eround-roesrath-400.json" with {type:"json"};

// Public register hardware from the December projection. The dynamic MCP
// counts below are synthetic and use the isolated eRound response contract.
export async function verifyERoundPowerGroups(pool: Pool): Promise<void> {
  const projectionId=randomUUID(), operatorName="Pfalzwerke AG", providerId=bundesnetzagenturDescriptor.id;
  const now=new Date("2026-12-19T10:00:00Z"), time=now.toISOString(), hash="e".repeat(64);
  const offenburg={city:"Offenburg",street:"Freiburger Str.",houseNumber:"29",postalCode:"77652"};
  const bremen={city:"Bremen",street:"Duckwitzstr.",houseNumber:"49",postalCode:"28199"};
  const wittlich={city:"WITTLICH",street:"Römerstraße",houseNumber:"53",postalCode:"54516"};
  const station=(address:typeof bremen, ref:string, latitude:number, longitude:number,
    powers:number[], prefix?:string):NormalizedLocationObservation => {
    const sourceReference = { providerId,sourceRecordId:ref,qualityTier:"authority" as const,contentHash:hash,observedAt:time,fetchedAt:time };
    return {rawPayload:{},location:{id:randomUUID(),operatorName,name:operatorName,address,active:true,sourceReference,
      coordinate:{latitude,longitude}, chargingPoints:powers.map((maximumPowerKW,i)=>{
        const id=prefix ? prefix+String(i+1) : null;
        return {id:randomUUID(),maximumPowerKW,sourceReference,availability:{state:"unknown",isLive:false},
          ...(id ? {nativeIdentity:id,canonicalEVSEIdentity:id,providerEVSEKey:id,identityDecision:"exact" as const} :
            {identityDecision:"unresolved" as const}), connectors:[{sourceValue:maximumPowerKW>=50?registerCCS:"Type 2",maximumPowerKW}]};
      })}};
  };
  const records=[
    station(offenburg,"1050876",48.469178,7.937377,[300,300]),
    station(offenburg,"1050877",48.469167,7.937330,[300,300]),
    station(offenburg,"1050878",48.469143,7.937370,[22,22]),
    station(bremen,"1050289",53.064140,8.772260,[43,50]),
    station(bremen,"1050290",53.064140,8.772260,[22,22]),
    station(bremen,"1147612",53.064021,8.771089,[50,50],"DEPWAEALP22537X018000"),
    station(bremen,"1147613",53.064160,8.771240,[320,320],"DEPWAEENC22285X017960"),
    station(bremen,"1147618",53.064200,8.771310,[320,320],"DEPWAEENC22285X017970"),
    station(bremen,"1147620",53.064160,8.771240,[320,320],"DEPWAEENC22285X017980"),
    station(bremen,"1147621",53.064160,8.771240,[320,320],"DEPWAEENC22285X017990"),
    station(wittlich,"1050661",49.977,6.89,[150,150]),
    station(wittlich,"1050662",49.977,6.89,[300,300]),
    station(wittlich,"1050663",49.977,6.89,[22,22]),
  ];
  const locations=records.map(r=>r.location),parks=buildChargingParkProjection(locations),campuses=buildChargingCampusProjection(locations,parks);
  const writer=new ProjectionWriter(pool),repo=new PostgresCandidateAvailability(pool);
  const read=(index:number,minimumPowerKW:MinimumPowerKW)=>{
    const park=parks.find(p=>p.memberLocationIds.includes(locations[index]!.id))!;
    return repo.read({projectionId,minimumPowerKW,candidateKind:"park",expiresAt:+now+3_600_000,germanStatusPolicy:"lastReported"},
      [{id:park.id,operatorNames:[operatorName]}],now);
  };
  const reset=()=>pool.query("DELETE FROM nextstop.viafrei_site_cache WHERE projection_id=$1",[projectionId]);
  let requests=0, wrongCount=false;
  const client=new ViaFreiClient((_url,opts)=>{
    assert.ok(typeof opts?.body==="string");
    const {id,method,params}=JSON.parse(opts.body) as {id:number;method:string;params:{arguments:{lat:number;min_power_kw:number;limit:number}}};
    if (method==="initialize") return Promise.resolve(Response.json({jsonrpc:"2.0",id,result:{protocolVersion:"2025-03-26"}},{headers:{"mcp-session-id":"sample"}}));
    if (method==="notifications/initialized") return Promise.resolve(new Response(null,{status:202}));
    requests++;
    assert.equal(params.arguments.min_power_kw,300);
    assert.equal(params.arguments.limit,1);
    const source = [
      {lat:48.469173,lon:7.937354,siteId:"bd0b5be21cbf3ba55f50c8d16db9219c",address:offenburg,count:4,maxPowerKw:300},
      {lat:53.06406,lon:8.771189,siteId:"59ba01ecdf55832f8e0e2bd1c3842039",address:bremen,count:8,maxPowerKw:320},
      {lat:49.97713,lon:6.889915,siteId:"d42cc66ee69c727764290bd538a2c5eb",address:wittlich,count:2,maxPowerKw:300},
    ].find(s=>s.lat===params.arguments.lat);
    assert.ok(source);
    const {lat,lon,siteId,address,count,maxPowerKw}=source;
    const total=count+(wrongCount?1:0);
    const {metadata,...raw}=sample, original=sample.sites[0]!;
    const row={...original,siteId,siteIds:[siteId],maxPowerKw,lat,lon,
      address:{city:address===wittlich?"Wittlich":address.city,street:address.street.replace("Str.","Straße").replace("str.","straße"),
        number:address.houseNumber,postcode:address.postalCode},
      connectors:[{type:"CCS2",powerKw:maxPowerKw,count:total}],status:{...original.status,stale:false,total,free:total-1,occupied:1}};
    return Promise.resolve(Response.json({jsonrpc:"2.0",id,result:{structuredContent:{...raw,sites:[row]},_meta:metadata}}));
  },()=>now);
  const refresh=async(index:number,minimum:MinimumPowerKW)=>{
    const result=await read(index,minimum);
    const anchor=result.powerGroupSiteIds?.[0];
    if (anchor) await refreshViaFreiSite(pool,{projectionId,anchorLocationId:anchor,includePowerGroups:true},client,()=>now);
    return (await read(index,minimum)).candidates[0]!.availability;
  };
  try {
    await writer.create({id:projectionId,sourceDatasetHash:hash,sourceObservedAt:time,builtAt:time,activeSources:[providerId],
      unavailableSources:[],coverageStatus:"complete"});
    await writer.writeObservations(projectionId,records);
    await writer.writeParks(projectionId,parks);await writer.writeCampuses(projectionId,campuses);
    await writer.publish(projectionId,{locationCount:13,chargingPointCount:26,parkCount:3,campusCount:3,quarantineCount:0,conflictCount:0},time);
    for(const [index,minimum,count] of [[0,200,4],[3,300,8]] as const) {
      const reading=await refresh(index,minimum);
      assert.deepEqual([reading.knownAvailable,reading.knownUnavailable,reading.unknown],[count-1,1,0]);
      assert.equal((await read(index,22)).candidates[0]!.availability.knownAvailable,0);
    }
    assert.equal(requests,2);
    assert.equal((await read(0,50)).candidates[0]!.availability.knownAvailable,3);
    assert.equal((await read(3,50)).candidates[0]!.availability.knownAvailable,0);
    await reset();
    wrongCount=true;
    assert.equal((await refresh(0,200)).unknown,4);
    assert.equal(requests,3);
    await reset();
    wrongCount=false;
    const rival=locations[5]!.chargingPoints[0]!;
    const setClaim=(key:string)=>pool.query(`UPDATE nextstop.normalized_charging_points SET canonical_evse_identity=$3,
      provider_evse_key=$3,native_identity=$3 WHERE projection_id=$1 AND charging_point_id=$2`,[projectionId,rival.id,key]);
    await setClaim("DEPWAEALP22270X0012401");
    assert.equal((await refresh(0,200)).unknown,4,"a distant native claim must block an anonymous pair");
    await reset();
    await setClaim(rival.nativeIdentity!);
    await pool.query(`UPDATE nextstop.normalized_charging_points SET maximum_power_kw=300,
      connectors=jsonb_build_array(jsonb_build_object('sourceValue',$3::text,'maximumPowerKW',300))
      WHERE projection_id=$1 AND location_id=$2`,[projectionId,locations[2]!.id,registerCCS]);
    assert.equal((await refresh(0,200)).unknown,6,"a newly qualified installation cannot be omitted");
    await pool.query(`UPDATE nextstop.normalized_charging_points SET canonical_evse_identity='DEPWAECONFLICT',provider_evse_key='DEPWAECONFLICT',
      native_identity='DEPWAECONFLICT' WHERE projection_id=$1 AND charging_point_id=$2`,[projectionId,locations[7]!.chargingPoints[0]!.id]);
    assert.equal((await refresh(3,300)).unknown,8);
    assert.equal(requests,3,"a conflicting identity must block the source request");
    // Both 150 kW outlets are independent of the two 300 kW ones. The AC
    // discrepancy (22 kW in the register, 11 kW in eRound) is below both.
    const high=await refresh(10,300);
    assert.deepEqual([high.knownAvailable,high.knownUnavailable,high.unknown],[1,1,0]);
    assert.equal(requests,4);
    assert.equal((await read(10,200)).candidates[0]!.availability.knownAvailable,1);
    assert.equal((await read(10,150)).candidates[0]!.availability.unknown,4);
    // A lower published rating still matters if it meets the driver's filter,
    // even when the register reports that same installation as slower.
    await pool.query(`UPDATE nextstop.normalized_charging_points SET maximum_power_kw=100,
      connectors=jsonb_build_array(jsonb_build_object('sourceValue',$3::text,'maximumPowerKW',100))
      WHERE projection_id=$1 AND location_id=$2`,[projectionId,locations[10]!.id,registerCCS]);
    assert.equal((await read(10,150)).candidates[0]!.availability.unknown,2);
    await reset();
    await setClaim("DEPWAEALP22270X0114101");
    assert.equal((await refresh(10,300)).unknown,2);
    assert.equal(requests,4,"a conflicting EVSE ID elsewhere also blocks the top group");
  } finally {
    await reset();
    await pool.query("DELETE FROM nextstop.projection_versions WHERE id=$1",[projectionId]);
  }
}
