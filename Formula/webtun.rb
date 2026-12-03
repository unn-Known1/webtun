class Webtun < Formula
  desc "Self-hosted web terminal, file explorer, Git & Cloudflare Tunnel"
  homepage "https://github.com/unn-Known1/webtun"
  url "https://registry.npmjs.org/webtun/-/webtun-2.4.4.tgz"
  sha256 "REPLACE_WITH_RELEASE_TARBALL_SHA256"
  license "MIT"

  depends_on "node@22"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink Dir["#{libexec}/bin/*"]
  end

  service do
    run [opt_bin/"webtun", "--port", "3000"]
    keep_alive true
    working_dir var/"webtun"
    log_path var/"log/webtun.log"
    error_log_path var/"log/webtun.error.log"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/webtun --version")
  end
end
