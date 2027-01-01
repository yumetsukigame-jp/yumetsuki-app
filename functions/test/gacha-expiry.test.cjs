/* eslint-disable @typescript-eslint/no-require-imports -- Tests compiled expiry handling. */
const {test}=require("node:test"), assert=require("node:assert/strict");
const {gachaHasExpired}=require("../lib/gachaExpiry");
test("a Japan month-end deadline is the same instant under UTC and Japan runtimes",()=>{
 const expiresAt={toDate:()=>new Date("2027-02-28T23:59:59.999+09:00")};
 const previous=process.env.TZ;
 try { for(const zone of ["UTC","Asia/Tokyo"]){process.env.TZ=zone;
  for(const stamp of ["2027-02-28T15:00:00+09:00","2027-02-28T23:59:59.998+09:00"]) assert.equal(gachaHasExpired(expiresAt,Date.parse(stamp)),false);
  assert.equal(gachaHasExpired(expiresAt,Date.parse("2027-03-01T00:00:00+09:00")),true);
 }}finally{if(previous===undefined)delete process.env.TZ;else process.env.TZ=previous;}
});
test("unlimited expiry and exact deadline retain the previous boundary semantics",()=>{
 assert.equal(gachaHasExpired(null),false);assert.equal(gachaHasExpired(undefined),false);
 const expiresAt={toDate:()=>new Date(1000)};
 assert.equal(gachaHasExpired(expiresAt,999),false);assert.equal(gachaHasExpired(expiresAt,1000),false);assert.equal(gachaHasExpired(expiresAt,1001),true);
});
