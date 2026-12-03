// The loopback transport forwards the original accounts host so the test can distinguish brands.
import assert from 'node:assert/strict';

export const qrAppId = 'cli_registered_fixture';
export const qrSecret = 'registered-fixture-secret';
export const scanner = 'ou_scanned_fixture';

export class RegistrationFixture {
  outcome = 'confirmed';
  visits = [];
  challenge = 0;
  pollCount = 0;

  reply(host, body) {
    const form = new URLSearchParams(body);
    const action = form.get('action');
    this.visits.push([host, action]);
    if (action === 'init') {
      assert.equal(host, 'accounts.feishu.cn');
      return [200, { supported_auth_methods: ['client_secret'] }];
    }
    if (action === 'begin') {
      assert.equal(host, 'accounts.feishu.cn');
      assert.equal(form.get('archetype'), 'PersonalAgent');
      assert.equal(form.get('auth_method'), 'client_secret');
      assert.ok(form.get('request_user_info').split(' ').includes('open_id'));
      this.challenge++;
      this.pollCount = 0;
      return [200, { device_code: 'private-fixture-device-' + this.challenge,
        verification_uri_complete: 'https://accounts.feishu.cn/device?user_code=visible-' + this.challenge,
        interval: 1, expire_in: this.outcome === 'deadline' ? 1 : 60 }];
    }
    assert.equal(action, 'poll');
    assert.equal(form.get('device_code'), 'private-fixture-device-' + this.challenge);
    this.pollCount++;
    if (this.outcome === 'lark' && host === 'accounts.feishu.cn') {
      return [400, { error: 'authorization_pending', user_info: { tenant_brand: 'lark' } }];
    }
    assert.equal(host, this.outcome === 'lark' ? 'accounts.larksuite.com' : 'accounts.feishu.cn');
    if (['access_denied', 'expired_token', 'authorization_pending'].includes(this.outcome)) return [400, { error: this.outcome }];
    if (this.outcome === 'lark' && this.pollCount === 2) return [400, { error: 'authorization_pending' }];
    return [200, { client_id: qrAppId, client_secret: qrSecret,
      user_info: this.outcome === 'no-user' ? {} : { open_id: scanner, tenant_brand: this.outcome === 'lark' ? 'lark' : 'feishu' } }];
  }
}
