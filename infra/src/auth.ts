import { CfnOutput, RemovalPolicy, SecretValue, type Stack } from "aws-cdk-lib";
import * as cognito from "aws-cdk-lib/aws-cognito";
import { type Config } from "./config.js";

export function configureAuth(stack: Stack, config: Config, name: string) {
  const pool = new cognito.UserPool(stack, "Users", {
    userPoolName: name,
    featurePlan: cognito.FeaturePlan.ESSENTIALS,
    selfSignUpEnabled: true,
    signInAliases: { email: true },
    autoVerify: { email: true },
    standardAttributes: { email: { required: true, mutable: true } },
    accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
    email: cognito.UserPoolEmail.withCognito(),
    signInCaseSensitive: false,
    deletionProtection: config.stage === "prod",
    removalPolicy:
      config.stage === "prod" ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
  });
  const domain = pool.addDomain("ManagedLogin", {
    cognitoDomain: {
      domainPrefix: config.domainPrefix ?? `${name}-${stack.account}`,
    },
    managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
  });
  const scope = new cognito.ResourceServerScope({
    scopeName: "access",
    scopeDescription: "Access the film assets API",
  });
  const resource = pool.addResourceServer("ApiScopes", {
    identifier: "film-assets",
    scopes: [scope],
  });
  const providers = [cognito.UserPoolClientIdentityProvider.COGNITO];
  let google: cognito.UserPoolIdentityProviderGoogle | undefined;
  if (config.googleClientId && config.googleSecretVersion) {
    google = new cognito.UserPoolIdentityProviderGoogle(stack, "Google", {
      userPool: pool,
      clientId: config.googleClientId,
      clientSecretValue: SecretValue.secretsManager(`${name}/cognito/google`, {
        versionId: config.googleSecretVersion,
      }),
      scopes: ["openid", "email", "profile"],
      attributeMapping: {
        email: cognito.ProviderAttribute.GOOGLE_EMAIL,
        emailVerified: cognito.ProviderAttribute.other("email_verified"),
      },
    });
    providers.push(cognito.UserPoolClientIdentityProvider.GOOGLE);
  }
  const client = pool.addClient("Browser", {
    generateSecret: false,
    authFlows: { userSrp: false },
    preventUserExistenceErrors: true,
    disableOAuth: false,
    supportedIdentityProviders: providers,
    oAuth: {
      flows: { authorizationCodeGrant: true },
      scopes: [
        cognito.OAuthScope.OPENID,
        cognito.OAuthScope.EMAIL,
        cognito.OAuthScope.PROFILE,
        cognito.OAuthScope.resourceServer(resource, scope),
      ],
      callbackUrls: config.callbackUrls,
      logoutUrls: config.logoutUrls,
    },
  });
  if (google) client.node.addDependency(google);
  const managedLogin = new cognito.CfnManagedLoginBranding(
    stack,
    "ManagedLoginBranding",
    {
      clientId: client.userPoolClientId,
      userPoolId: pool.userPoolId,
      useCognitoProvidedValues: true,
    },
  );
  managedLogin.node.addDependency(domain);

  new CfnOutput(stack, "CognitoPoolId", { value: pool.userPoolId });
  new CfnOutput(stack, "CognitoClientId", { value: client.userPoolClientId });
  new CfnOutput(stack, "CognitoDomain", { value: domain.baseUrl() });
  return {
    domain: domain.baseUrl(),
    issuer: pool.userPoolProviderUrl,
    audience: client.userPoolClientId,
    scope: "film-assets/access",
  };
}
