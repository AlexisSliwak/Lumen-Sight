import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {chooseInferenceProfile} from '../runtime.js';
import {CameraAuthenticationError} from '../services/camera-errors.js';
import {
  onvifResponseFailure,
  parseProbeMatches,
  parseProfiles,
} from '../services/onvif.js';

function fixture(name: string): string {
  return readFileSync(
    new URL(`../../tests/fixtures/${name}`, import.meta.url),
    'utf8',
  );
}

test('ONVIF discovery merges endpoint, addresses, and scopes', () => {
  const xml = fixture('onvif-probe-match.xml');
  assert.deepEqual(parseProbeMatches(xml), [{
    endpointReference: 'urn:uuid:synthetic-camera-1',
    xaddrs: [
      'http://192.0.2.10/onvif/device_service',
    ],
    scopes: [
      'onvif://www.onvif.org/Profile/Streaming',
      'onvif://www.onvif.org/name/Synthetic_Patio',
    ],
  }]);
});

test('recorded ONVIF authentication faults and malformed responses are classified safely', () => {
  const authenticationFailure = onvifResponseFailure(
    401,
    fixture('onvif-auth-failure.xml'),
  );
  assert.ok(authenticationFailure instanceof CameraAuthenticationError);
  assert.equal(
    authenticationFailure.message.includes('synthetic credentials'),
    false,
  );
  const malformed = fixture('onvif-malformed-response.xml');
  assert.deepEqual(parseProbeMatches(malformed), []);
  assert.deepEqual(parseProfiles(malformed, 'T'), []);
});

test('Profile T is selected before Profile S and lowest resolution wins', () => {
  const profiles = [
    ...parseProfiles(`
      <trt:Profiles token="legacy-main"><tt:Name>Main</tt:Name>
        <tt:VideoEncoderConfiguration><tt:Encoding>H264</tt:Encoding>
          <tt:Resolution><tt:Width>1920</tt:Width><tt:Height>1080</tt:Height></tt:Resolution>
        </tt:VideoEncoderConfiguration>
      </trt:Profiles>`, 'S'),
    ...parseProfiles(`
      <tr2:Profiles token="profile-t-main"><tt:Name>Profile T Main</tt:Name>
        <tt:VideoEncoderConfiguration><tt:Encoding>H265</tt:Encoding>
          <tt:Resolution><tt:Width>1920</tt:Width><tt:Height>1080</tt:Height></tt:Resolution>
        </tt:VideoEncoderConfiguration>
      </tr2:Profiles>
      <tr2:Profiles token="profile-t-low"><tt:Name>Profile T Low</tt:Name>
        <tt:VideoEncoderConfiguration><tt:Encoding>H264</tt:Encoding>
          <tt:Resolution><tt:Width>640</tt:Width><tt:Height>360</tt:Height></tt:Resolution>
        </tt:VideoEncoderConfiguration>
      </tr2:Profiles>`, 'T'),
  ];
  assert.equal(chooseInferenceProfile(profiles)?.token, 'profile-t-low');
});
