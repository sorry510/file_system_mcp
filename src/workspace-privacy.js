const privateNames = new Set([
    '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.password-store', '.netrc', '.npmrc',
    '.git-credentials', '.zsh_history', '.bash_history', '.zsh_sessions', '.pgpass', '.my.cnf',
    '.zshrc', '.zprofile', '.bashrc', '.bash_profile', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'known_hosts',
    'keychains', 'cookies', 'login data', 'credentials.json', 'secrets.json', 'remote.env', 'gateway.env'
]);

const privateLibrary = new Set([
    'accounts', 'application support', 'cloudstorage', 'containers', 'cookies', 'group containers',
    'keychains', 'mail', 'messages', 'mobile documents', 'safari'
]);

export function isSensitivePath(path) {
    const parts = path.normalize('NFKC').toLowerCase().split('/');
    return parts.some((part, index) => privateNames.has(part) || part === '.env' || part.startsWith('.env.') ||
        /\.(?:pem|key|p12|pfx|jks|kdbx|keychain(?:-db)?)$/.test(part) ||
        (parts[index - 1] === 'library' && privateLibrary.has(part)) ||
        (parts[index - 1] === '.config' && part === 'gcloud'));
}

export function isSensitiveLine(text) {
    return /\b(?:password|passwd|api[-_ ]?key|access[-_ ]?token|client[-_ ]?secret|secret[-_ ]?key|authorization)\b["']?\s*[:=]|\bBearer\s+[\w.-]{8,}/i.test(text);
}
