const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');

const utilPath = require.resolve('../src/util');
const moduleInfo = {
    ModuleName: 'onnxruntime.dll',
    FileName: 'C:\\test-runtime\\onnxruntime.dll',
    ProductVersion: '1.0'
};
const gpu = (pid, parentPid, flags = '') => ({
    ProcessId: pid,
    ParentProcessId: parentPid,
    CommandLine: `msedge.exe --type=gpu-process ${flags}`
});

function createRunner(t, execSync) {
    t.mock.method(childProcess, 'execSync', execSync);
    delete require.cache[utilPath];
    const { WebNNRunner } = require(utilPath);
    t.after(() => { delete require.cache[utilPath]; });
    const runner = new WebNNRunner({});
    runner.browserRootPid = 100;
    return runner;
}

for (const flags of ['', '--webnn-ort-ignore-ep-blocklist']) {
    test(`DLL inspection ignores unrelated GPU processes when test flags are ${flags ? 'present' : 'absent'}`, async t => {
        const runner = createRunner(t, command => {
            if (command.startsWith('Get-CimInstance')) {
                assert.match(command, /Select-Object ProcessId,ParentProcessId,CommandLine/);
                return JSON.stringify([
                    gpu(201, 200),
                    gpu(301, 300, '--webnn-ort-ignore-ep-blocklist'),
                    { ProcessId: 102, ParentProcessId: 100, CommandLine: 'msedge.exe --type=renderer' },
                    gpu(101, 100, flags)
                ]);
            }
            assert.match(command, /Get-Process -Id 101 /);
            return JSON.stringify(moduleInfo);
        });
        const result = await runner.checkOnnxruntimeDlls('msedge.exe', 0);
        assert.equal(result.found, true);
        assert.deepEqual(result.modules, [moduleInfo]);
    });
}

test('DLL inspection never reads unrelated modules when the owned GPU process is missing', async t => {
    const runner = createRunner(t, command => {
        assert.match(command, /^Get-CimInstance/);
        return JSON.stringify(gpu(201, 200, '--webnn-ort-ignore-ep-blocklist'));
    });
    assert.deepEqual(await runner.checkOnnxruntimeDlls('msedge.exe', 0), {
        found: false,
        error: 'GPU process for test browser (root PID: 100) not found'
    });
});

test('DLL inspection retries discovery and uses the replacement GPU process', async t => {
    let queries = 0;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const runner = createRunner(t, command => {
        if (command.startsWith('Get-CimInstance')) {
            queries++;
            return JSON.stringify(queries === 1 ? gpu(201, 200) : gpu(103, 100));
        }
        assert.match(command, /Get-Process -Id 103 /);
        return JSON.stringify(moduleInfo);
    });
    const pending = runner.checkOnnxruntimeDlls('msedge.exe', 1);
    t.mock.timers.tick(2000);
    assert.equal((await pending).found, true);
    assert.equal(queries, 2);
});

test('DLL inspection rediscovers the Node-launched browser when its root PID was cleared', async t => {
    const runner = createRunner(t, command => {
        if (command.startsWith('powershell -ExecutionPolicy')) return '100\n';
        if (command.startsWith('Get-CimInstance')) return JSON.stringify(gpu(101, 100));
        assert.match(command, /Get-Process -Id 101 /);
        return JSON.stringify(moduleInfo);
    });
    runner.browserRootPid = null;
    assert.equal((await runner.checkOnnxruntimeDlls('msedge.exe', 0)).found, true);
    assert.equal(runner.browserRootPid, 100);
});

test('DLL inspection fails explicitly when the test browser root cannot be identified', async t => {
    const runner = createRunner(t, command => {
        assert.match(command, /^powershell -ExecutionPolicy/);
        return '';
    });
    runner.browserRootPid = null;
    assert.deepEqual(await runner.checkOnnxruntimeDlls('msedge.exe', 0), {
        found: false,
        error: 'Test browser root PID not found; cannot identify its GPU process'
    });
});

test('a browser restart tracks the replacement root PID so cleanup and DLL checks follow it', async t => {
    const killed = [];
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const runner = createRunner(t, command => {
        if (command.startsWith('taskkill')) { killed.push(command); return ''; }
        assert.match(command, /^powershell -ExecutionPolicy/);
        return '200\n';
    });
    runner.browserProcessName = 'msedge.exe';
    runner.launchNewBrowser = async () => ({ context: {}, page: {} });
    const pending = runner.restartBrowserAndContext();
    t.mock.timers.tick(3000);
    await pending;
    assert.deepEqual(killed, ['taskkill /F /T /PID 100']);
    assert.equal(runner.browserRootPid, 200);
});
