package llm

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	tokenURL   = "https://oauth2.googleapis.com/token"
	tokenScope = "https://www.googleapis.com/auth/cloud-platform"
	tokenLife  = time.Hour
	renewEarly = 5 * time.Minute
	signInTime = 10 * time.Second
)

type serviceAccount struct {
	http  *http.Client
	email string
	keyID string
	key   *rsa.PrivateKey
	mu    sync.Mutex
	token string
	until time.Time
}

func newServiceAccount(raw string, client *http.Client) (*serviceAccount, error) {
	invalid := errors.New("NATIVE_VERTEX_CREDENTIALS must be the JSON key of a service account with client_email and private_key")
	var file struct {
		Email string `json:"client_email"`
		KeyID string `json:"private_key_id"`
		Key   string `json:"private_key"`
	}
	if json.Unmarshal([]byte(raw), &file) != nil || file.Email == "" {
		return nil, invalid
	}
	block, _ := pem.Decode([]byte(file.Key))
	if block == nil {
		return nil, invalid
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	key, ok := parsed.(*rsa.PrivateKey)
	if err != nil || !ok {
		return nil, invalid
	}
	return &serviceAccount{http: client, email: file.Email, keyID: file.KeyID, key: key}, nil
}

func (s *serviceAccount) sign(ctx context.Context, h http.Header) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if time.Until(s.until) < renewEarly {
		if err := s.renew(ctx); err != nil && time.Until(s.until) <= 0 {
			return err
		}
	}
	h.Set("Authorization", "Bearer "+s.token)
	return nil
}

func (s *serviceAccount) renew(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, signInTime)
	defer cancel()
	assertion, err := s.assertion(time.Now())
	if err != nil {
		return err
	}
	form := url.Values{"grant_type": {"urn:ietf:params:oauth:grant-type:jwt-bearer"}, "assertion": {assertion}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, tokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, err := s.http.Do(req)
	if err != nil {
		return &Failure{Reason: "no connection to Google's sign-in", Retry: true}
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return &Failure{Status: res.StatusCode, Reason: "Google does not accept the service account of NATIVE_VERTEX_CREDENTIALS", Retry: res.StatusCode >= 500 || res.StatusCode == http.StatusTooManyRequests}
	}
	var answer struct {
		Token   string `json:"access_token"`
		Seconds int    `json:"expires_in"`
	}
	if json.NewDecoder(res.Body).Decode(&answer) != nil || answer.Token == "" {
		return &Failure{Reason: "Google's sign-in gave no access token", Retry: true}
	}
	s.token, s.until = answer.Token, time.Now().Add(time.Duration(answer.Seconds)*time.Second)
	return nil
}

func (s *serviceAccount) assertion(now time.Time) (string, error) {
	head, err := json.Marshal(map[string]string{"alg": "RS256", "typ": "JWT", "kid": s.keyID})
	if err != nil {
		return "", err
	}
	claims, err := json.Marshal(map[string]any{"iss": s.email, "scope": tokenScope, "aud": tokenURL, "iat": now.Unix(), "exp": now.Add(tokenLife).Unix()})
	if err != nil {
		return "", err
	}
	text := base64.RawURLEncoding.EncodeToString(head) + "." + base64.RawURLEncoding.EncodeToString(claims)
	sum := sha256.Sum256([]byte(text))
	signature, err := rsa.SignPKCS1v15(rand.Reader, s.key, crypto.SHA256, sum[:])
	return text + "." + base64.RawURLEncoding.EncodeToString(signature), err
}
