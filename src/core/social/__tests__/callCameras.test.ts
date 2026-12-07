import { callVideoInputs, nextCallCamera, cameraSwitchConstraints } from '../callCameras';

const devices = [
  {kind:'videoinput', deviceId:'ultra', label:'untrusted localized name', facing:'environment'},
  {kind:'videoinput', deviceId:'front', label:'arbitrary name', facing:'front'},
  {kind:'videoinput', deviceId:'tele', label:'another arbitrary name', facing:'environment'},
  {kind:'videoinput', deviceId:'wide', label:'no label heuristic', facing:'environment'},
  {kind:'videoinput', deviceId:'virtual', label:'virtual', facing:'environment'},
];
it('treats native rear lens/virtual variants as one direction and chooses primary by SDK facing, never enumeration labels/IDs', () => {
  const choices = callVideoInputs(devices,true);
  expect(choices.map(choice=>choice.facing)).toEqual(['front','environment']);
  const rear = nextCallCamera(choices,'front','user')!;
  expect(cameraSwitchConstraints(rear,true,{width:1280,height:720,frameRate:30})).toEqual({facingMode:'environment',width:1280,height:720,frameRate:30});
  expect(cameraSwitchConstraints(rear,true)).not.toHaveProperty('deviceId');
  expect(nextCallCamera(choices,'actual-default-rear-id','environment')?.facing).toBe('front');
});
it('does not offer a flip among rear-only native variants',()=>{
  const choices=callVideoInputs(devices.filter(d=>d.facing==='environment'),true);
  expect(choices).toHaveLength(1);expect(nextCallCamera(choices,'wide','environment')).toBeUndefined();
});
it('keeps individual desktop cameras and the browser physical device picker',()=>{
  const choices=callVideoInputs(devices,false);expect(choices).toHaveLength(5);
  expect(cameraSwitchConstraints(nextCallCamera(choices,'front')!,false)).toEqual({deviceId:'tele'});
});
it('deduplicates device IDs and preserves a simple front/back pair',()=>{
  const pair=[devices[1],devices[0]];
  expect(callVideoInputs([...pair,pair[0]],true)).toEqual(pair.map(({kind: _kind,...device})=>device));
});
