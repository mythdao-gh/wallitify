// Minimal dapp consuming the merged Wallitify provider via window.ethereum.
// Framework-free on purpose: the provider is a plain EIP-1193 object.

const log = (msg) => {
  document.getElementById("log").textContent += msg + "\n";
};

function getProvider() {
  if (!window.ethereum) {
    log("window.ethereum not found — is the Wallitify extension installed?");
    return null;
  }
  return window.ethereum;
}

async function call(method, params) {
  const provider = getProvider();
  if (!provider) return undefined;
  try {
    const result = await provider.request(params !== undefined ? { method, params } : { method });
    log(`${method} -> ${JSON.stringify(result)}`);
    return result;
  } catch (err) {
    log(`${method} ERROR ${err.code}: ${err.message}`);
    return undefined;
  }
}

document.getElementById("connect").onclick = async () => {
  const accounts = await call("eth_requestAccounts");
  if (accounts) document.getElementById("accountList").textContent = accounts.join("\n");
};
document.getElementById("accounts").onclick = async () => {
  const accounts = await call("eth_accounts");
  if (accounts) document.getElementById("accountList").textContent = accounts.join("\n") || "(none)";
};
document.getElementById("chain").onclick = () => call("eth_chainId");
document.getElementById("sign").onclick = async () => {
  const accounts = await call("eth_accounts");
  if (!accounts || accounts.length === 0) return;
  await call("personal_sign", ["hello from demo dapp", accounts[0]]);
};

const provider = getProvider();
if (provider) {
  provider.on("accountsChanged", (accounts) => {
    document.getElementById("accountList").textContent = accounts.join("\n") || "(none)";
    log(`accountsChanged -> ${JSON.stringify(accounts)}`);
  });
  provider.on("chainChanged", (chainId) => log(`chainChanged -> ${chainId}`));
}
