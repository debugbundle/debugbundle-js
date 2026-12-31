export interface BotClassification {
  client_kind: "human" | "bot" | "unknown";
  bot_family?: string;
}

const KNOWN_BOTS: Array<{ family: string; markers: readonly string[] }> = [
  {
    family: "Googlebot",
    markers: [
      "googlebot",
      "adsbot-google",
      "google-inspectiontool",
      "googleother",
      "google-extended",
      "google-cloudvertexbot",
      "mediapartners-google",
      "apis-google",
      "storebot-google",
      "google-read-aloud"
    ]
  },
  { family: "Bingbot", markers: ["bingbot", "msnbot", "bingpreview", "adidxbot"] },
  { family: "DuckDuckBot", markers: ["duckduckbot", "duckassistbot"] },
  { family: "Applebot", markers: ["applebot"] },
  {
    family: "YandexBot",
    markers: [
      "yandexbot",
      "yandexaccessibilitybot",
      "yandexmobilebot",
      "yandeximages",
      "yandexmetrika"
    ]
  },
  { family: "Baiduspider", markers: ["baiduspider"] },
  { family: "FacebookBot", markers: ["facebookexternalhit", "facebot"] },
  {
    family: "MetaBot",
    markers: ["meta-externalagent", "meta-externalfetcher", "meta-webindexer"]
  },
  { family: "LinkedInBot", markers: ["linkedinbot"] },
  { family: "TwitterBot", markers: ["twitterbot"] },
  { family: "Slackbot", markers: ["slackbot"] },
  { family: "OpenAIBot", markers: ["gptbot", "oai-searchbot", "chatgpt-user"] },
  { family: "AnthropicBot", markers: ["claudebot", "claude-web", "anthropic-ai"] },
  { family: "PerplexityBot", markers: ["perplexitybot", "perplexity-user"] },
  { family: "MistralBot", markers: ["mistralai-user"] },
  { family: "CommonCrawlBot", markers: ["ccbot"] },
  { family: "CohereBot", markers: ["cohere-ai", "cohere-training-data-crawler"] },
  { family: "DeepSeekBot", markers: ["deepseek"] },
  { family: "ByteDanceBot", markers: ["bytespider", "toutiaospider"] },
  { family: "AlibabaBot", markers: ["yisouspider", "alibot", "qwen"] },
  { family: "QihooBot", markers: ["360spider"] },
  { family: "ShenmaBot", markers: ["shenmaspider"] },
  { family: "SosoBot", markers: ["sosospider"] },
  { family: "AmazonBot", markers: ["amazonbot"] },
  { family: "AhrefsBot", markers: ["ahrefsbot"] },
  { family: "SemrushBot", markers: ["semrushbot"] },
  { family: "MJ12Bot", markers: ["mj12bot"] },
  { family: "PetalBot", markers: ["petalbot"] },
  { family: "SogouBot", markers: ["sogou"] },
  {
    family: "AICrawlerBot",
    markers: ["diffbot", "firecrawl", "timpibot", "velenpublicwebcrawler", "omgili", "webz.io"]
  },
  { family: "MessagingPreviewBot", markers: ["whatsapp/", "telegrambot", "discordbot"] },
  {
    family: "HeadlessBrowser",
    markers: [
      "headlesschrome",
      "playwright",
      "puppeteer",
      "phantomjs",
      "chrome-lighthouse",
      "lighthouse",
      "selenium",
      "webdriver"
    ]
  },
  {
    family: "SecurityScanner",
    markers: ["nuclei", "zgrab", "nikto", "sqlmap", "censys", "shodan", "masscan", "acunetix"]
  },
  { family: "HttpClientBot", markers: ["curl/", "wget/", "python-requests", "go-http-client", "scrapy/"] },
  {
    family: "UptimeMonitor",
    markers: [
      "uptimerobot",
      "pingdom",
      "statuscake",
      "datadog/synthetics",
      "checkly",
      "newrelicpinger"
    ]
  }
];

export function classifyCaptureRuleClientFromUserAgent(
  userAgent: string | null | undefined
): BotClassification {
  if (userAgent === null || userAgent === undefined) {
    return { client_kind: "unknown" };
  }
  const lower = userAgent.toLowerCase();
  const known = KNOWN_BOTS.find((entry) => entry.markers.some((marker) => lower.includes(marker)));
  if (known !== undefined) {
    return { client_kind: "bot", bot_family: known.family };
  }
  const sanitized = lower.replace(/\bcubot\b/g, "");
  if (["bot", "crawler", "spider", "slurp", "webindexer"].some((marker) => sanitized.includes(marker))) {
    return { client_kind: "bot", bot_family: "OtherBot" };
  }
  return { client_kind: "human" };
}
