package egress

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	"lumi/internal/redact"
)

func (r *registry) readLogin() (user, password string, err error) {
	raw, err := os.ReadFile(r.login)
	if err != nil {
		return "", "", fmt.Errorf("%s: the file cannot be read", loginFile)
	}
	var docker struct {
		Auths map[string]struct {
			Auth     string `json:"auth"`
			Username string `json:"username"`
			Password string `json:"password"`
		} `json:"auths"`
	}
	if json.Unmarshal(raw, &docker) != nil {
		return "", "", fmt.Errorf("%s: not a Docker configuration in JSON", loginFile)
	}
	for _, name := range []string{r.host, "https://" + r.host, "https://" + r.host + "/"} {
		entry, ok := docker.Auths[name]
		if !ok {
			continue
		}
		user, password = entry.Username, entry.Password
		if pair, err := base64.StdEncoding.DecodeString(entry.Auth); err == nil && entry.Auth != "" {
			user, password, _ = strings.Cut(string(pair), ":")
		}
		if user == "" || password == "" || strings.ContainsAny(user+password, "\r\n") {
			return "", "", fmt.Errorf("%s: the entry for %s has no user name and password", loginFile, r.host)
		}
		redact.Hold(password)
		return user, password, nil
	}
	return "", "", fmt.Errorf("%s: no entry for %s under auths", loginFile, r.host)
}

func (r *registry) certificate() (*tls.Certificate, error) {
	pair, err := tls.LoadX509KeyPair(r.cert, r.key)
	if err != nil {
		return nil, fmt.Errorf("%s and %s: not a certificate in PEM and the key that belongs to it", certFile, keyFile)
	}
	return &pair, nil
}

func (r *registry) checkCertificate(now time.Time) error {
	pair, err := r.certificate()
	if err != nil {
		return err
	}
	switch leaf := pair.Leaf; {
	case leaf.IsCA:
		return fmt.Errorf("%s: the first certificate is a CA; put the certificate for %s first", certFile, r.host)
	case leaf.VerifyHostname(r.host) != nil:
		return fmt.Errorf("%s: the certificate is not for %s", certFile, r.host)
	case now.Before(leaf.NotBefore):
		return fmt.Errorf("%s: the certificate is not valid yet", certFile)
	case now.After(leaf.NotAfter):
		return fmt.Errorf("%s: the certificate has expired", certFile)
	}
	return nil
}

func (r *registry) watchCertificate(ctx context.Context) {
	daily := time.NewTicker(24 * time.Hour)
	defer daily.Stop()
	for {
		r.warnBeforeExpiry(time.Now())
		select {
		case <-ctx.Done():
			return
		case <-daily.C:
		}
	}
}

func (r *registry) warnBeforeExpiry(now time.Time) {
	pair, err := r.certificate()
	if err != nil {
		r.log.Error("the certificate for private images cannot be read; pulls fail", "error", err)
		return
	}
	if left := pair.Leaf.NotAfter.Sub(now); left < renewWarning {
		r.log.Warn("the certificate for private images expires soon; pulls fail after that", "host", r.host, "days_left", max(0, int(left.Hours()/24)), "advice", "renew the file in "+certFile)
	}
}
