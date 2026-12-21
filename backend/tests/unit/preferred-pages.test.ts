import test from "node:test";
import assert from "node:assert/strict";
import { stationHint,sourceURL } from "../../src/providers/preferred-sources/pages.js";

void test("public station URLs are only hints for the hosted tool and citation targets",()=>{
  const shell={brand:"shell" as const,street:"Robert-Bosch-Straße",houseNumber:"10",city:"Scheppach",postalCode:"89343",
    key:"s0",powerKW:[300,300],stationNumber:"10024964",options:[]};
  const url="https://find.shell.com/de/fuel/10024964";
  assert.equal(stationHint(shell),url);
  assert.equal(sourceURL("shell",url,shell.stationNumber),url);
  assert.equal(sourceURL("shell",url,"11111111"),undefined);
  for(const malformed of [url+"?token=abc",url+"#test",url.replace("shell.com","shell.com.invalid"),
    "https://find.shell.com/","https://user@find.shell.com/de/fuel/10024964","http://find.shell.com/de/fuel/10024964"]) {
    assert.equal(sourceURL("shell",malformed),undefined);
  }
  assert.equal(sourceURL("ionity","https://maps.ionity.eu/"),undefined);
  assert.equal(sourceURL("ionity","https://maps.ionity.eu/stations/friedberg"),"https://maps.ionity.eu/stations/friedberg");
  assert.equal(stationHint({...shell,brand:"jet",city:"Günzburg",street:"Lochfelbenstraße",houseNumber:"39"}),
    "https://www.jet.de/tankstellen/guenzburg/lochfelbenstrasse-39");
});
