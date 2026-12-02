import * as assert from 'node:assert';
import { clientExeName, resolveAgainst } from '../paths';

suite('client executable settings', () => {
  test('a full path yields the process name the sidecar matches', () => {
    assert.strictEqual(
      clientExeName('C:\\games\\horizon\\horizon-client.exe', 'horizon-client.exe'),
      'horizon-client.exe'
    );
    assert.strictEqual(
      clientExeName('D:/build/target/release/horizon-client.exe', 'horizon-client.exe'),
      'horizon-client.exe'
    );
  });

  test('an empty path falls back to the process-name setting', () => {
    assert.strictEqual(clientExeName('', 'custom-client.exe'), 'custom-client.exe');
    assert.strictEqual(clientExeName('   ', 'custom-client.exe'), 'custom-client.exe');
  });

  test('a bare name is passed through unchanged', () => {
    assert.strictEqual(clientExeName('horizon-client.exe', 'ignored.exe'), 'horizon-client.exe');
  });

  test('a relative path is resolved against the workspace root', () => {
    assert.strictEqual(
      resolveAgainst('C:\\ws', 'MineSect\\target\\release\\horizon-client.exe'),
      'C:\\ws\\MineSect\\target\\release\\horizon-client.exe'
    );
  });

  test('an absolute path and a missing root are left alone', () => {
    assert.strictEqual(resolveAgainst('C:\\ws', 'D:\\game\\horizon-client.exe'), 'D:\\game\\horizon-client.exe');
    assert.strictEqual(resolveAgainst(undefined, 'MineSect\\horizon-client.exe'), 'MineSect\\horizon-client.exe');
  });
});
